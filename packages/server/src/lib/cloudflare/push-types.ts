export interface PushPayload {
  title?: string;
  body?: string;
  image?: string;
  sound?: string;
  badge?: number;
  data?: Record<string, unknown>;
  silent?: boolean;
  collapseId?: string;
  ttl?: number;
  /** FCM-specific overrides (merged into android config) */
  fcm?: Record<string, unknown>;
}

export interface PushSendOptions {
  token: string;
  platform: string;
  payload: PushPayload;
}

export interface PushSendResult {
  success: boolean;
  /** true → token is invalid, may be removed if it is still the registered token */
  remove?: boolean;
  /** true → transient error, should retry */
  retry?: boolean;
  error?: string;
}

export interface PushTopicResult {
  success: boolean;
  error?: string;
}

/** Delivery and topic membership; device registration belongs to the application. */
export interface PushSender {
  send(options: PushSendOptions): Promise<PushSendResult>;
  sendToTopic(topic: string, payload: PushPayload): Promise<PushSendResult>;
  broadcast(payload: PushPayload): Promise<PushSendResult>;
  subscribeTokenToTopic(token: string, topic: string): Promise<PushTopicResult>;
  unsubscribeTokenFromTopic(token: string, topic: string): Promise<PushTopicResult>;
}
