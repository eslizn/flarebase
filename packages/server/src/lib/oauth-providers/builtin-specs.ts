import {
  fetchOAuthResponse,
  isOAuthEmailVerified,
  safeProviderErrorCode,
  type OAuth2ProviderSpec,
} from './base.js';

export const BUILTIN_OAUTH2_SPECS: Record<string, OAuth2ProviderSpec> = {
  google: {
    name: 'google',
    label: 'Google',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    extraAuthParams: { access_type: 'offline', prompt: 'consent' },
    pkce: 'optional',
    includeIdToken: true,
    includeRefreshToken: true,
    includeExpiresIn: true,
    userInfoUrl: 'https://www.googleapis.com/oauth2/v2/userinfo',
    userInfoErrorLabel: 'userinfo',
    parseUserInfo: (data) => ({
      providerUserId: String(data.id),
      email: (data.email as string) || null,
      emailVerified: isOAuthEmailVerified(data.verified_email),
      displayName: (data.name as string) || null,
      avatarUrl: (data.picture as string) || null,
      raw: data,
    }),
  },

  github: {
    name: 'github',
    label: 'GitHub',
    authUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    scope: 'read:user user:email',
    includeResponseType: false,
    tokenBodyFormat: 'json',
    includeGrantType: false,
    tokenHeaders: { Accept: 'application/json' },
    checkTokenError: (data, label) => {
      if (data.error) throw new Error(`${label} OAuth error: ${safeProviderErrorCode(data.error)}`);
    },
    fetchUserInfo: async (accessToken) => {
      const [userResp, emailsResp] = await Promise.all([
        fetchOAuthResponse('https://api.github.com/user', {
          headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'FlareBase' },
        }),
        fetchOAuthResponse('https://api.github.com/user/emails', {
          headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'FlareBase' },
        }),
      ]);
      if (!userResp.ok) throw new Error(`GitHub user API failed: ${userResp.status}`);
      const userData = await userResp.json() as Record<string, unknown>;

      let email: string | null = null;
      let emailVerified = false;
      if (emailsResp.ok) {
        const emails = await emailsResp.json() as Array<{ email: string; primary: boolean; verified: boolean }>;
        const primary = emails.find((e) => e.primary && e.verified);
        if (primary) {
          email = primary.email;
          emailVerified = primary.verified;
        }
      }

      return {
        providerUserId: String(userData.id),
        email,
        emailVerified,
        displayName: (userData.name as string) || (userData.login as string) || null,
        avatarUrl: (userData.avatar_url as string) || null,
        raw: userData,
      };
    },
  },

  discord: {
    name: 'discord',
    label: 'Discord',
    authUrl: 'https://discord.com/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/v10/oauth2/token',
    scope: 'identify email',
    userInfoUrl: 'https://discord.com/api/v10/users/@me',
    parseUserInfo: (data) => {
      const avatarHash = data.avatar as string | null;
      const avatarUrl = avatarHash
        ? `https://cdn.discordapp.com/avatars/${data.id}/${avatarHash}.png`
        : null;
      return {
        providerUserId: String(data.id),
        email: (data.email as string) || null,
        emailVerified: isOAuthEmailVerified(data.verified),
        displayName: (data.global_name as string) || (data.username as string) || null,
        avatarUrl,
        raw: data,
      };
    },
  },

  microsoft: {
    name: 'microsoft',
    label: 'Microsoft',
    authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scope: 'openid email profile',
    pkce: 'optional',
    tokenExtraBody: { scope: 'openid email profile' },
    includeIdToken: true,
    includeRefreshToken: true,
    includeExpiresIn: true,
    userInfoUrl: 'https://graph.microsoft.com/oidc/userinfo',
    userInfoErrorLabel: 'userinfo',
    parseUserInfo: (data) => ({
      providerUserId: String(data.sub),
      email: (data.email as string) || null,
      emailVerified: isOAuthEmailVerified(data.email_verified),
      displayName: (data.name as string) || null,
      avatarUrl: null,
      raw: data,
    }),
  },

  facebook: {
    name: 'facebook',
    label: 'Facebook',
    authUrl: 'https://www.facebook.com/v19.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v19.0/oauth/access_token',
    scope: 'email,public_profile',
    includeGrantType: false,
    defaultTokenType: 'bearer',
    includeExpiresIn: true,
    userInfoUrl: 'https://graph.facebook.com/v19.0/me?fields=id,name,email,picture.type(large)',
    parseUserInfo: (data) => {
      const picture = data.picture as { data?: { url?: string } } | undefined;
      return {
        providerUserId: String(data.id),
        email: (data.email as string) || null,
        emailVerified: false,
        displayName: (data.name as string) || null,
        avatarUrl: picture?.data?.url || null,
        raw: data,
      };
    },
  },

  kakao: {
    name: 'kakao',
    label: 'Kakao',
    authUrl: 'https://kauth.kakao.com/oauth/authorize',
    tokenUrl: 'https://kauth.kakao.com/oauth/token',
    includeRefreshToken: true,
    includeExpiresIn: true,
    userInfoUrl: 'https://kapi.kakao.com/v2/user/me',
    parseUserInfo: (data) => {
      const account = data.kakao_account as Record<string, unknown> | undefined;
      const profile = account?.profile as Record<string, unknown> | undefined;
      return {
        providerUserId: String(data.id),
        email: (account?.email as string) || null,
        emailVerified: isOAuthEmailVerified(account?.is_email_verified),
        displayName: (profile?.nickname as string) || null,
        avatarUrl: (profile?.profile_image_url as string) || null,
        raw: data,
      };
    },
  },

  naver: {
    name: 'naver',
    label: 'Naver',
    authUrl: 'https://nid.naver.com/oauth2.0/authorize',
    tokenUrl: 'https://nid.naver.com/oauth2.0/token',
    includeRedirectUriInToken: false,
    includeRefreshToken: true,
    includeExpiresIn: true,
    parseExpiresIn: (value) => (typeof value === 'string' ? parseInt(value) : (value as number | undefined)),
    userInfoUrl: 'https://openapi.naver.com/v1/nid/me',
    parseUserInfo: (data) => {
      const response = data.response as Record<string, unknown> | undefined;
      return {
        providerUserId: String(response?.id),
        email: (response?.email as string) || null,
        emailVerified: false,
        displayName: (response?.name as string) || (response?.nickname as string) || null,
        avatarUrl: (response?.profile_image as string) || null,
        raw: data,
      };
    },
  },

  x: {
    name: 'x',
    label: 'X',
    authUrl: 'https://twitter.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    scope: 'tweet.read users.read',
    pkce: 'required',
    tokenAuth: 'basic-and-client-id',
    includeRefreshToken: true,
    includeExpiresIn: true,
    userInfoUrl: 'https://api.x.com/2/users/me?user.fields=profile_image_url,name,username',
    parseUserInfo: (json) => {
      const data = json.data as Record<string, unknown>;
      return {
        providerUserId: String(data.id),
        email: null,
        emailVerified: false,
        displayName: (data.name as string) || (data.username as string) || null,
        avatarUrl: (data.profile_image_url as string) || null,
        raw: json,
      };
    },
  },

  reddit: {
    name: 'reddit',
    label: 'Reddit',
    authUrl: 'https://www.reddit.com/api/v1/authorize',
    tokenUrl: 'https://www.reddit.com/api/v1/access_token',
    scope: 'identity',
    extraAuthParams: { duration: 'permanent' },
    tokenAuth: 'basic',
    tokenHeaders: { 'User-Agent': 'FlareBase OAuth/1.0' },
    includeRefreshToken: true,
    includeExpiresIn: true,
    userInfoUrl: 'https://oauth.reddit.com/api/v1/me',
    userInfoHeaders: (accessToken) => ({
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': 'FlareBase OAuth/1.0',
    }),
    parseUserInfo: (data) => ({
      providerUserId: String(data.id),
      email: null,
      emailVerified: false,
      displayName: (data.name as string) || null,
      avatarUrl: (data.snoovatar_img as string) || (data.icon_img as string) || null,
      raw: data,
    }),
  },

  line: {
    name: 'line',
    label: 'Line',
    authUrl: 'https://access.line.me/oauth2/v2.1/authorize',
    tokenUrl: 'https://api.line.me/oauth2/v2.1/token',
    scope: 'profile openid email',
    includeIdToken: true,
    includeRefreshToken: true,
    includeExpiresIn: true,
    userInfoUrl: 'https://api.line.me/v2/profile',
    parseUserInfo: (data) => ({
      providerUserId: String(data.userId),
      email: null,
      emailVerified: false,
      displayName: (data.displayName as string) || null,
      avatarUrl: (data.pictureUrl as string) || null,
      raw: data,
    }),
  },

  slack: {
    name: 'slack',
    label: 'Slack',
    authUrl: 'https://slack.com/openid/connect/authorize',
    tokenUrl: 'https://slack.com/api/openid.connect.token',
    scope: 'openid email profile',
    defaultTokenType: 'bearer',
    includeIdToken: true,
    checkTokenError: (data, label) => {
      if (!data.ok) throw new Error(`${label} OAuth error: ${safeProviderErrorCode(data.error)}`);
    },
    userInfoUrl: 'https://slack.com/api/openid.connect.userInfo',
    userInfoErrorLabel: 'userinfo',
    parseUserInfo: (data, label) => {
      if (data.ok === false) {
        throw new Error(`${label} userinfo error: ${safeProviderErrorCode(data.error)}`);
      }
      return {
        providerUserId: String(data.sub),
        email: (data.email as string) || null,
        emailVerified: isOAuthEmailVerified(data.email_verified),
        displayName: (data.name as string) || null,
        avatarUrl: (data.picture as string) || null,
        raw: data,
      };
    },
  },

  spotify: {
    name: 'spotify',
    label: 'Spotify',
    authUrl: 'https://accounts.spotify.com/authorize',
    tokenUrl: 'https://accounts.spotify.com/api/token',
    scope: 'user-read-email user-read-private',
    tokenAuth: 'basic',
    includeRefreshToken: true,
    includeExpiresIn: true,
    userInfoUrl: 'https://api.spotify.com/v1/me',
    parseUserInfo: (data) => {
      const images = data.images as Array<{ url: string }> | undefined;
      return {
        providerUserId: String(data.id),
        email: (data.email as string) || null,
        emailVerified: false,
        displayName: (data.display_name as string) || null,
        avatarUrl: images?.[0]?.url || null,
        raw: data,
      };
    },
  },

  twitch: {
    name: 'twitch',
    label: 'Twitch',
    authUrl: 'https://id.twitch.tv/oauth2/authorize',
    tokenUrl: 'https://id.twitch.tv/oauth2/token',
    scope: 'user:read:email',
    includeRefreshToken: true,
    includeExpiresIn: true,
    userInfoUrl: 'https://api.twitch.tv/helix/users',
    userInfoHeaders: (accessToken, config) => ({
      Authorization: `Bearer ${accessToken}`,
      'Client-Id': config.clientId,
    }),
    parseUserInfo: (json) => {
      const users = json.data as Array<Record<string, unknown>>;
      const data = users?.[0];
      if (!data) throw new Error('Twitch user not found');
      return {
        providerUserId: String(data.id),
        email: (data.email as string) || null,
        emailVerified: isOAuthEmailVerified(data.email_verified),
        displayName: (data.display_name as string) || (data.login as string) || null,
        avatarUrl: (data.profile_image_url as string) || null,
        raw: data,
      };
    },
  },
};
