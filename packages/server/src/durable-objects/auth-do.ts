/** Cloudflare composition for short-lived OAuth state. Auth records remain in D1. */
import { DurableObject } from 'cloudflare:workers';
import { OAuthCoordinator } from './oauth-coordinator.js';

export class AuthDO extends DurableObject {
  private readonly oauth = new OAuthCoordinator(
    this.ctx.storage,
    { now: Date.now },
  );

  fetch(request: Request): Promise<Response> {
    return this.oauth.fetch(request);
  }

  alarm(): Promise<void> {
    return this.oauth.alarm();
  }
}
