export type CaptchaVerification =
  | { status: 'verified'; action?: string; hostname?: string }
  | { status: 'rejected'; reasons: string[] }
  | { status: 'unavailable'; transient: boolean };

export interface TurnstileVerifier {
  verify(input: { token: string; clientIp?: string }): Promise<CaptchaVerification>;
}
