/**
 * 微信客服 (WeCom Kefu) server API wire types — `qyapi.weixin.qq.com/cgi-bin/kf/*`.
 *
 * Reference docs:
 *  - 开发指引: https://kf.weixin.qq.com/api/doc/path/93304
 *  - 接收消息和事件: https://kf.weixin.qq.com/api/doc/path/94745
 *  - 发送消息: https://kf.weixin.qq.com/api/doc/path/94744
 *  - 发送客服欢迎语: https://kf.weixin.qq.com/api/doc/path/95123
 *  - 撤回消息: https://kf.weixin.qq.com/api/doc/path/96020
 *  - 获取客户基础信息: https://kf.weixin.qq.com/api/doc/path/95166
 *
 * This module is intentionally wire-shaped (snake_case, optional fields as the
 * server omits them). The channel's public/normalised shapes live in the
 * transport and port modules; only `WecomKfInboundMessage` is shared here
 * because it is the transport → runner contract.
 *
 * No field in this file is a local secret: `corpId` / `secret` / callback
 * Token and EncodingAESKey are supplied at runtime (see `credentials.ts`) and
 * never appear in examples or tests.
 */

/** Default API origin for the WeCom server API. */
export const DEFAULT_WECOM_KF_BASE_URL = 'https://qyapi.weixin.qq.com';

/**
 * `errcode` meaning the access token is invalid/expired. The client refreshes
 * the cached token once and retries the call.
 */
export const WECOM_KF_TOKEN_INVALID_CODES: readonly number[] = [40014, 42001];
/** `errcode` meaning the corp id / app secret pair was rejected (fatal). */
export const WECOM_KF_CREDENTIAL_INVALID_CODES: readonly number[] = [40001, 40013, 41002, 41004];
/** `errcode` meaning the KF account (`open_kfid`) is unknown/forbidden (fatal). */
export const WECOM_KF_ACCOUNT_INVALID_CODES: readonly number[] = [
  95001, 95002, 95003, 95004, 95005, 95006,
];

/**
 * Message `origin` values reported by `sync_msg`.
 *  - 3: sent by the WeChat customer (the only origin that triggers an agent run)
 *  - 4: system-pushed event message
 *  - 5: sent by a 接待人员 inside WeCom (echo of a reply typed by a human agent)
 */
export const WecomKfMsgOrigin = {
  EXTERNAL_USER: 3,
  SYSTEM: 4,
  SERVICER: 5,
} as const;

/**
 * Conversation service state (`service_state/trans`).
 *  - 0 未处理（新接入）
 *  - 1 由智能助手接待  ← the state in which the server API may send messages
 *  - 2 待接入池排队中
 *  - 3 由人工接待
 *  - 4 已结束
 */
export const WecomKfServiceState = {
  NEW: 0,
  SMART_ASSISTANT: 1,
  QUEUING: 2,
  HUMAN: 3,
  ENDED: 4,
} as const;

/** Event `event_type` values relevant to this bridge. */
export const WecomKfEventType = {
  ENTER_SESSION: 'enter_session',
  MSG_SEND_FAIL: 'msg_send_fail',
  MSG_RECALL: 'msg_recall',
  SERVICER_STATUS_CHANGE: 'servicer_status_change',
  SESSION_STATUS_CHANGE: 'session_status_change',
  USER_RECALL_MSG: 'user_recall_msg',
  REJECT_SWITCH_CHANGE: 'reject_switch_change',
} as const;

/** One message/event returned by `kf/sync_msg`. */
export interface WecomKfMessage {
  msgid: string;
  open_kfid: string;
  external_userid?: string;
  /** Epoch seconds as reported by the server. */
  send_time?: number;
  /** See {@link WecomKfMsgOrigin}. Absent on very old servers. */
  origin?: number;
  servicer_userid?: string;
  /** `text` | `image` | `voice` | `video` | `file` | `link` | `location` |
   *  `business_card` | `miniprogram` | `msgmenu` | `event` | ... */
  msgtype: string;
  text?: WecomKfTextContent;
  image?: WecomKfMediaContent;
  voice?: WecomKfMediaContent;
  video?: WecomKfMediaContent;
  file?: WecomKfMediaContent;
  link?: WecomKfLinkContent;
  location?: Record<string, unknown>;
  business_card?: Record<string, unknown>;
  miniprogram?: Record<string, unknown>;
  msgmenu?: Record<string, unknown>;
  event?: WecomKfEventContent;
  /** Forward-compatible: unknown item kinds must not break normalisation. */
  [key: string]: unknown;
}

export interface WecomKfTextContent {
  /** Text body; the server caps this at 2048 *bytes* (UTF-8). */
  content: string;
  menu_id?: string;
}

export interface WecomKfMediaContent {
  media_id: string;
}

export interface WecomKfLinkContent {
  title: string;
  desc?: string;
  url: string;
  pic_url?: string;
}

/** Fields carried by a `msgtype: "event"` sync item. */
export interface WecomKfEventContent {
  event_type: string;
  open_kfid?: string;
  external_userid?: string;
  servicer_userid?: string;
  old_servicer_userid?: string;
  new_servicer_userid?: string;
  scene?: string;
  scene_param?: string;
  /** Welcome-code for `enter_session`; single use, valid for 20 s. */
  welcome_code?: string;
  fail_msgid?: string;
  fail_type?: number;
  status?: number;
  change_type?: number;
  msg_code?: string;
  recall_msgid?: string;
  reject_switch?: number;
}

/** `POST kf/sync_msg` request body. */
export interface WecomKfSyncMsgRequest {
  /** `next_cursor` from the previous call; omitted on first call. */
  cursor?: string;
  /**
   * Callback `Token` from a `kf_msg_or_event` event (10 min validity).
   * Optional: without it the endpoint applies a strict rate limit.
   */
  token?: string;
  /** 1..1000, default 1000. */
  limit?: number;
  /** 0 = amr (default), 1 = silk. */
  voice_format?: number;
  /** Restrict the sync to one KF account. */
  open_kfid?: string;
}

export interface WecomKfSyncMsgResponse {
  errcode?: number;
  errmsg?: string;
  next_cursor?: string;
  has_more?: number;
  msg_list?: WecomKfMessage[];
}

/** `POST kf/send_msg` request body (also used by `send_msg_on_event`). */
export interface WecomKfSendMsgRequest {
  /** `send_msg_on_event`: the one-time code from an event. */
  code?: string;
  /** Recipient `external_userid`. Required by `send_msg`. */
  touser?: string;
  /** KF account id. Required by `send_msg`. */
  open_kfid?: string;
  /** Optional caller-supplied idempotency id (server may echo it). */
  msgid?: string;
  msgtype: string;
  text?: WecomKfTextContent;
}

export interface WecomKfSendMsgResponse {
  errcode?: number;
  errmsg?: string;
  msgid?: string;
}

/** `POST kf/recall_msg` request body. */
export interface WecomKfRecallMsgRequest {
  msgid: string;
}

export interface WecomKfRecallMsgResponse {
  errcode?: number;
  errmsg?: string;
}

/** `POST kf/service_state/trans` request body. */
export interface WecomKfServiceStateTransRequest {
  open_kfid: string;
  external_userid: string;
  /** Target state, see {@link WecomKfServiceState}. */
  service_state: number;
  /** Required when `service_state` is 3 (人工接待): the receiving agent. */
  servicer_userid?: string;
}

export interface WecomKfServiceStateTransResponse {
  errcode?: number;
  errmsg?: string;
  /** Reply code for the state-change prompt (may be redeemable by send_msg_on_event). */
  msg_code?: string;
}

/** `POST kf/customer/batchget` request body. */
export interface WecomKfCustomerBatchGetRequest {
  external_userid_list: string[];
}

/** One customer profile returned by `kf/customer/batchget`. */
export interface WecomKfCustomer {
  external_userid: string;
  nickname?: string;
  avatar?: string;
  gender?: number;
  unionid?: string;
  enter_session_context?: {
    scene?: string;
    scene_param?: string;
    wechat_channels?: Record<string, unknown>;
  };
}

export interface WecomKfCustomerBatchGetResponse {
  errcode?: number;
  errmsg?: string;
  customer_list?: WecomKfCustomer[];
  invalid_external_userid?: string[];
}

/** `GET cgi-bin/gettoken` response. */
export interface WecomAccessTokenResponse {
  errcode?: number;
  errmsg?: string;
  access_token?: string;
  expires_in?: number;
}

/**
 * Normalised inbound item handed from the transport to the runner.
 *
 * Only `origin === WecomKfMsgOrigin.EXTERNAL_USER` messages normally reach the
 * runner as user input; system events (enter_session / recall / send-fail) are
 * also surfaced so the runner can answer the welcome event and stay quiet on
 * irrelevant events.
 */
export interface WecomKfInboundMessage {
  /** Server message id (unique per message). */
  msgid: string;
  openKfId: string;
  /** WeChat customer's id in this corp; absent for non-customer events. */
  externalUserId?: string;
  /** Epoch ms at which the transport normalised the item. */
  receivedAt: number;
  /** Server send time (epoch seconds), when present. */
  sendTime?: number;
  origin?: number;
  /** Wire msgtype: `text`, `event`, `image`, ... */
  msgType: string;
  /** Trimmed text for `msgtype === "text"`, else `''`. */
  text: string;
  /** Event payload for `msgtype === "event"`. */
  event?: WecomKfEventContent;
  /** Raw wire item (kept for diagnostics and future media support). */
  raw: WecomKfMessage;
}

/** Options accepted by the protocol client. */
export interface WecomKfClientOptions {
  /** Defaults to {@link DEFAULT_WECOM_KF_BASE_URL}. Test seams may point at a fake server. */
  baseUrl?: string;
  corpId: string;
  /** 微信客服 Secret. Never logged. */
  secret: string;
  /** Per-request timeout; defaults to 15 s (sync_msg uses 20 s). */
  timeoutMs?: number;
  /** Test seam: fetch implementation (defaults to global fetch). */
  fetchImpl?: typeof fetch;
  /** Test seam: clock used for token expiry bookkeeping. */
  now?: () => number;
}

/**
 * The server-API surface the channel needs. Implemented in `api.ts`; the
 * transport, port and tests code against this interface so they can inject a
 * fake client.
 */
export interface WecomKfClient {
  /**
   * Return a valid access token, refreshing it when the cached one is missing
   * or about to expire. `forceRefresh` ignores the cache (used after 40014).
   */
  getAccessToken(forceRefresh?: boolean): Promise<string>;

  /** Pull messages/events. `token` (from a callback event) is optional. */
  syncMsg(
    request: WecomKfSyncMsgRequest,
    options?: { signal?: AbortSignal },
  ): Promise<WecomKfSyncMsgResponse>;

  /** Reply to a customer. Returns the server message id. */
  sendText(input: {
    openKfId: string;
    touser: string;
    content: string;
  }): Promise<WecomKfSendMsgResponse & { msgid?: string }>;

  /** Send a welcome/prompt message bound to an event `code`. */
  sendTextOnEvent(input: {
    code: string;
    content: string;
  }): Promise<WecomKfSendMsgResponse>;

  /** Recall a message previously sent through `send_msg`. */
  recallMsg(msgid: string): Promise<void>;

  /** Change a conversation's service state (e.g. claim it for the assistant). */
  transServiceState(input: {
    openKfId: string;
    externalUserId: string;
    serviceState: number;
    servicerUserId?: string;
  }): Promise<WecomKfServiceStateTransResponse>;

  /** Fetch basic customer profiles (nickname/avatar/scene). */
  customerBatchGet(externalUserIds: string[]): Promise<WecomKfCustomerBatchGetResponse>;
}
