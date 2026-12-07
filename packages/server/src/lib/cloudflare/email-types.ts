export interface EmailSendOptions {
  to: string;
  subject: string;
  html: string;
  idempotencyKey?: string;
}

export interface EmailSendResult {
  success: boolean;
  messageId?: string;
}

/** Transactional mail; only providers that deduplicate may advertise idempotency. */
export interface EmailSender {
  readonly supportsIdempotency: boolean;
  send(options: EmailSendOptions): Promise<EmailSendResult>;
}
