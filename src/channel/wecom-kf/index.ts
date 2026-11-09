/**
 * 微信客服 (WeCom Kefu) channel — public surface.
 *
 * Layers:
 *  - `protocol/`  server-API wire types, HTTP client, callback crypto
 *  - `config.ts`  the single hand-editable channel config file (0600)
 *  - `callback.ts`/`transport.ts` inbound callback server + sync_msg drain
 *  - `port.ts`    outbound {@link ChannelPort} implementation (text, recall)
 */
export {
  DEFAULT_WECOM_KF_BASE_URL,
  WECOM_KF_ACCOUNT_INVALID_CODES,
  WECOM_KF_CREDENTIAL_INVALID_CODES,
  WECOM_KF_TOKEN_INVALID_CODES,
  WecomKfEventType,
  WecomKfMsgOrigin,
  WecomKfServiceState,
  type WecomAccessTokenResponse,
  type WecomKfClient,
  type WecomKfClientOptions,
  type WecomKfCustomer,
  type WecomKfCustomerBatchGetRequest,
  type WecomKfCustomerBatchGetResponse,
  type WecomKfEventContent,
  type WecomKfInboundMessage,
  type WecomKfLinkContent,
  type WecomKfMediaContent,
  type WecomKfMessage,
  type WecomKfRecallMsgRequest,
  type WecomKfRecallMsgResponse,
  type WecomKfSendMsgRequest,
  type WecomKfSendMsgResponse,
  type WecomKfServiceStateTransRequest,
  type WecomKfServiceStateTransResponse,
  type WecomKfSyncMsgRequest,
  type WecomKfSyncMsgResponse,
  type WecomKfTextContent,
} from './protocol/types';
export {
  WecomKfApiError,
  createWecomKfClient,
} from './protocol/api';
export {
  createWecomCallbackCrypto,
  normalizeEncodingAesKey,
  type WecomKfCallbackCrypto,
  type WecomKfCallbackCryptoOptions,
} from './protocol/crypto';
export {
  WECOM_KF_AES_KEY_LENGTH,
  WECOM_KF_DEFAULT_CALLBACK_HOST,
  WECOM_KF_DEFAULT_CALLBACK_PATH,
  WECOM_KF_DEFAULT_CALLBACK_PORT,
  WECOM_KF_DEFAULT_POLL_INTERVAL_MS,
  WECOM_KF_MIN_POLL_INTERVAL_MS,
  WECOM_KF_TOKEN_MAX_LENGTH,
  WECOM_KF_TOKEN_MIN_LENGTH,
  createWecomKfConfigTemplate,
  loadWecomKfChannelConfig,
  normalizeWecomKfChannelConfig,
  saveWecomKfChannelConfig,
  toWecomKfAccount,
  validateWecomKfChannelConfig,
  wecomKfChannelConfigPath,
  type WecomKfCallbackConfig,
  type WecomKfChannelConfig,
  type WecomKfReceiveMode,
} from './config';
export {
  normalizeWecomKfAccount,
  wecomKfStateDir,
  type WecomKfAccount,
  type WecomKfCallbackCredentials,
} from './credentials';
export {
  DEFAULT_WECOM_KF_CALLBACK_HOST,
  DEFAULT_WECOM_KF_CALLBACK_MAX_BODY_BYTES,
  DEFAULT_WECOM_KF_CALLBACK_PATH,
  DEFAULT_WECOM_KF_CALLBACK_PORT,
  WECOM_KF_MSG_OR_EVENT,
  parseWecomXml,
  startWecomKfCallbackServer,
  type WecomKfCallbackEvent,
  type WecomKfCallbackServer,
  type WecomKfCallbackServerOptions,
} from './callback';
export {
  WECOM_KF_SYNC_SEEN_LIMIT,
  WECOM_KF_SYNC_VERSION,
  loadWecomKfSync,
  rememberWecomKfMsgId,
  saveWecomKfSync,
  wecomKfSyncPath,
  type WecomKfSyncState,
} from './sync-store';
export {
  WecomKfCredentialsInvalidError,
  startWecomKfTransport,
  type WecomKfCallbackConfig as WecomKfTransportCallbackConfig,
  type WecomKfReceiveMode as WecomKfTransportReceiveMode,
  type WecomKfReceiveOptions,
  type WecomKfTransport,
  type WecomKfTransportOptions,
  type WecomKfTransportStatus,
} from './transport';
export {
  WECOM_KF_CAPABILITIES,
  WECOM_KF_MAX_TEXT_BYTES,
  WECOM_KF_MIN_SEND_INTERVAL_MS,
  createWecomKfChannelPort,
  createWecomKfOutboundThrottle,
  markdownToWecomKfText,
  splitWecomKfText,
  type WecomKfChannelPort,
  type WecomKfOutboundThrottle,
} from './port';
