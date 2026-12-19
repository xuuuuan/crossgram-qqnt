import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, open as openFile, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { types } from 'node:util'
import { AsyncQueue, deferred } from './async.js'
import {
  faceAssetVersion, isZipPayload, resolveFaceAssetImage, resolveFaceAssetMetaFromDirectory, sniffFaceImage,
  type FaceAssetImage, type FaceAssetMimeType, type FaceAssetTarget,
} from './face-asset-bundle.js'
import { markBridgeListener, observeAVSDKActions } from './listener-tee.js'
import { log, logPath } from './log.js'
import { resolveMultiForwardParticipants } from './multi-forward-participants.js'
import { decodeGroupReactionPush, type QQGroupReactionPush } from './reaction-push.js'
import type { PCMMediaLease } from './media-gateway.js'
import { lazyUploadSource, QQPacketClient, type DirectHighwayUpload, type QQPacketClientOptions } from './packet-client.js'
import type { NativeSysFace } from './packet-addon.js'
import {
  FLASH_TRANSFER_BLOCK_SIZE, flashTransferFormatCode, HIGHWAY_BLOCK_SIZE, type DirectImageSpec, type DirectMessagePart,
  type FlashTransferFileSpec, type PreparedImageUpload, replySnapshotElements,
  VIDEO_THUMBNAIL_BYTES,
} from './upload-protocol.js'
import { decodePttTo, encodePtt, MAX_VOICE_INPUT_BYTES, transcodePttFallbackTo } from './silk-audio.js'
import {
  GroupMsgMask,
  type BuddyRequest, type ContactMsgBoxInfo, type CustomEmotionData, type DoubtBuddyReqChange, type DoubtBuddyRequest, type EmojiLikesUserInfo, type FileTransNotifyInfo, type GroupFileListResult, type GroupMsgMaskInfo, type GroupNotify, type GroupProfileInfo,
  type InitSessionConfig, type KernelAVSDKService, type KernelGroupService, type KernelModule, type KernelSession, type MarketStickerPackInfo, type MemberInfo, type MsgElement,
  type MsgRecord, type NativeFriendGroup, type NativeUnreadCountEntry, type ProfileSimpleInfo, type RecentContactInfo, type UserProfileDetail,
} from './kernel-types.js'
import {
  conversationId, parseConversationId, type HistoryPage, type HistoryQuery, type MemberPage, type QQCallSignalEvent, type QQCard, type QQConversation, type QQConversationStatePatch, type QQConversationStateUpdate, type QQDraft, type QQEvent, type QQFolder, type QQGroupFilePage, type QQMarkReadResult, type QQMedia, type QQMediaLocator, type QQMediaUploadPlan, type QQMessage, type QQMultiForwardLocator, type QQReactionActorPage, type QQReactionContext, type QQReactionDefinition, type QQReactionState, type QQUnreadMentions,
  type QQFlashTransferManifest, type QQFlashTransferResult, type QQPokeResult, type QQRequest, type QQRequestKind, type QQRequestPage, type QQRequestStatus, type QQSendMediaSpec, type QQServiceMember, type QQSticker, type QQStickerPack, type QQStickerPackSummary, type QQStickerReference, type QQTextPart, type SendManifest,
  type QQGroupInvite, type QQLocation,
} from './protocol.js'

const REACTION_ASSET_META_TTL_MS = 10 * 60_000
const REACTION_BUNDLE_TAIL_BYTES = 96 * 1024
const REACTION_CATALOG_LOAD_TIMEOUT_MS = 4_500
/** 单个可选原生表情目录步骤的超时上限，超时后直接使用本地资源已构建的目录。 */
const REACTION_NATIVE_STEP_TIMEOUT_MS = 2_000
const FACE_ASSET_META_TTL_MS = 10 * 60_000
const MAX_FACE_RESOURCE_PROBE_TIMESTAMPS = 6
const MAX_CACHED_FACE_IMAGES = 64
const FACE_RESOURCE_SNIFF_BYTES = 64 * 1024

type ReactionAsset = {
  path?: string
  url?: string
  mimeType: FaceAssetMimeType
}

export const QQ_POKE_MAX_COUNT = 10

type FacePathAsset = {
  kind: 'path'
  path: string
  mimeType: FaceAssetMimeType
  size: number
  version: number
  width?: number
  height?: number
}

type FaceAssetEntry = FacePathAsset | {
  kind: 'bytes'
  bytes: Buffer
  mimeType: FaceAssetMimeType
  size: number
  version: number
  width?: number
  height?: number
}

export type ReactionAssetMetadata = {
  size: number
  version: number
  mimeType?: FaceAssetMimeType
  width?: number
  height?: number
  entry?: string
  source: 'path' | 'bundle' | 'payload'
}

type NativeMemberPage = {
  ids: Array<{ uid: string, index: number }>
  infos: Map<string, MemberInfo>
  finish: boolean
}

const CHAT_C2C = 1
const CHAT_GROUP = 2
const CHAT_DATA_LINE = 8
const CHAT_DATA_LINE_MOBILE = 134
const ELEMENT_TEXT = 1
const ELEMENT_IMAGE = 2
const ELEMENT_FILE = 3
const ELEMENT_FACE = 6
const ELEMENT_REPLY = 7
const ELEMENT_MARKET_FACE = 11
const ELEMENT_MULTI_FORWARD = 16
const ELEMENT_AV_RECORD = 21
const QQ_VOICE_WAVE_AMPLITUDES = [0, 18, 9, 23, 16, 17, 16, 15, 44, 17, 24, 20, 14, 15, 17]
const FLASH_TRANSFER_RETENTION_MS = 8 * 24 * 60 * 60_000
const SEND_FROM_SELF = new Set([1, 2])
const MEMBER_ADMIN = 3
const MEMBER_OWNER = 4
const MEMBER_SCENE_TTL_MS = 5 * 60_000
const MEMBER_SCENE_LIMIT = 64
const DELETE_DEDUP_TTL_MS = 60_000
const STICKER_MISSING_CACHE_TTL_MS = 30_000
const STALE_CURSOR_REPLAY_LIMIT = 512
const CALL_SIGNAL_EVENT_WINDOW_MS = 60_000
const CALL_SIGNAL_MAX_EVENTS_PER_WINDOW = 10
const CALL_SIGNAL_RELATION_ID_MAX_BYTES = 32
const CALL_SIGNAL_FROM_UID_MAX_BYTES = 128
const CALL_SIGNAL_ARGUMENT_MAX_BYTES = 16 * 1024
const CALL_SIGNAL_TUPLE_VERSION = 1
const CALL_SIGNAL_SECRET_BYTES = 32
const CALL_SIGNAL_PROCESS_EPOCH_BYTES = 16
const CALL_SIGNAL_ACTION_SCAN_BYTES = 4_096
const CALL_SIGNAL_TUPLE_DOMAIN = Buffer.from('qqnt-call-tuple-v1', 'ascii')
/** 戳一戳灰条的 JSON busiId。 */
const POKE_GRAY_TIP_BUSI_ID = '1061'
const POKE_INTERVAL_MS = 250
const POKE_NOTICE_TIMEOUT_MS = 2_500
const POKE_NOTICE_POLL_INTERVAL_MS = 400
const CALL_SIGNAL_ID_DOMAIN = Buffer.from('qqnt-call-id-v1', 'ascii')
const U64_MAX = 0xffff_ffff_ffff_ffffn
const CALL_SIGNAL_NONTERMINAL_QUEUE_LIMIT = 16
const CALL_SIGNAL_TERMINAL_QUEUE_LIMIT = 3
const CALL_SIGNAL_QUEUE_LIMIT = CALL_SIGNAL_NONTERMINAL_QUEUE_LIMIT + CALL_SIGNAL_TERMINAL_QUEUE_LIMIT
const AVSDK_ACCEPT_INVITE = 'trpc.qqrtc.av_appsvr.AvAppsvr.SsoAcceptInvite'
const AVSDK_REFUSE_INVITE = 'trpc.qqrtc.av_appsvr.AvAppsvr.SsoRefuseInvite'
const AVSDK_LOG_OUT = 'trpc.qqrtc.av_appsvr.AvAppsvr.SsoLogOut'
const AVSDK_ACCEPT_INVITE_BYTES = Buffer.from(AVSDK_ACCEPT_INVITE, 'ascii')
const AVSDK_REFUSE_INVITE_BYTES = Buffer.from(AVSDK_REFUSE_INVITE, 'ascii')
const AVSDK_LOG_OUT_BYTES = Buffer.from(AVSDK_LOG_OUT, 'ascii')
const FAVORITE_STICKER_PACK_ID = 'qq-favorites'
const FAVORITE_STICKER_POLL_INTERVAL_MS = 5 * 60_000
const FAVORITE_STICKER_EVENT_DEBOUNCE_MS = 1_000
const LOCAL_READ_ECHO_FALLBACK_MS = 10_000
type StickerImageMimeType = 'image/gif' | 'image/apng' | 'image/png' | 'image/jpeg' | 'image/webp' | 'image/bmp'
type FavoriteStickerMetadata = {
  width: number
  height: number
  mimeType?: StickerImageMimeType
  size?: number
}
type FavoriteStickerDigest = {
  size: number
  md5: string
  sha1: string
  width?: number
  height?: number
  mimeType?: StickerImageMimeType
}
const FAVORITE_STICKER_DIGEST_CACHE_LIMIT = 4_096
const FAVORITE_STICKER_FILE_CACHE_MAX_BYTES = 64 * 1024 * 1024
const FAVORITE_STICKER_FILE_CACHE_MAX_FILES = 256
const FAVORITE_STICKER_FILE_CACHE_MAX_SINGLE_BYTES = 16 * 1024 * 1024
const MSG_INFO_DUPLICATE_LOG_INTERVAL_MS = 60_000
const FAVORITE_STICKER_PACK_TITLE = 'QQ 收藏表情'
const FAVORITE_STICKER_VERSION = 2
const STICKER_METADATA_PROBE_BYTES = 256 * 1024
const STICKER_METADATA_PROBE_TIMEOUT_MS = 5_000
const MESSAGE_MEMBER_PROFILE_TIMEOUT_MS = 200
// QQ 用 kNoMoreMsg (2004000) 表示这一方向已经到达历史终点；响应仍可能携带最后一页消息。
const QQ_NO_MORE_MSG_RESULT = 2_004_000
const REQUEST_PAGE_LIMIT = 100
// Telegram 标准内置回应集合，集合外的 QQ 表情作为自定义表情下发。
const TELEGRAM_STANDARD_REACTIONS = new Set([
  '❤', '👍', '👎', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱', '🤬', '😢', '🎉', '🤩', '🤮', '💩',
  '🙏', '👌', '🕊', '🤡', '🥱', '🥴', '😍', '🐳', '❤‍🔥', '🌚', '🌭', '💯', '🤣', '⚡', '🍌', '🏆',
  '💔', '🤨', '😐', '🍓', '🍾', '💋', '🖕', '😈', '😴', '😭', '🤓', '👻', '👨‍💻', '👀', '🎃',
  '🙈', '😇', '😨', '🤝', '✍', '🤗', '🫡', '🎅', '🎄', '☃', '💅', '🤪', '🗿', '🆒', '💘', '🙉',
  '🦄', '😘', '💊', '🙊', '😎', '👾', '🤷‍♂', '🤷', '🤷‍♀', '😡', '😂',
])

export interface QQMediaLeaseIssuer {
  readonly isRunning?: boolean
  issueLease(context: { callId: string }): PCMMediaLease
  revokeCallLeases(callId: string): void
}

export interface QQKernelOptions {
  tempPath?: string
  sendTimeoutMs?: number
  userResolveTimeoutMs?: number
  packetClient?: QQPacketClientOptions
  deleteDedupTtlMs?: number
  stickerMissingCacheTtlMs?: number
  marketStickerMimeCacheDir?: string | false
  favoriteStickerDigestCacheDir?: string | false
  favoriteStickerFileCacheDir?: string | false
  favoriteStickerFileCacheMaxBytes?: number
  voiceInputLimitBytes?: number
  reactionNativeStepTimeoutMs?: number
  reactionCatalogLoadTimeoutMs?: number
  mediaGateway?: QQMediaLeaseIssuer
  callController?: QQCallController
}

export type QQCallOperation = 'accept' | 'reject' | 'hangup'

export interface QQCallController {
  control(operation: QQCallOperation): Promise<void>
}

export class QQMediaLeaseUnavailableError extends Error {
  constructor() {
    super('media lease unavailable')
    this.name = 'QQMediaLeaseUnavailableError'
  }
}

export class QQMediaLeaseAuthorizationError extends Error {
  constructor() {
    super('media lease unauthorized')
    this.name = 'QQMediaLeaseAuthorizationError'
  }
}

export class QQCallControlAuthorizationError extends Error {
  constructor() {
    super('call control is not authorized')
    this.name = 'QQCallControlAuthorizationError'
  }
}

export class QQCallControlUnavailableError extends Error {
  constructor() {
    super('QQ renderer call control is unavailable')
    this.name = 'QQCallControlUnavailableError'
  }
}

export class QQStickerAssetNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QQStickerAssetNotFoundError'
  }
}

class StaleFavoriteStickerDigestError extends Error {
  constructor(readonly staged: { path: string, digest: FavoriteStickerDigest }) {
    super('cached favorite sticker digest does not match remote asset')
    this.name = 'StaleFavoriteStickerDigestError'
  }
}

export class QQRequestApiUnavailableError extends Error {
  constructor() {
    super('QQNT request API is unavailable')
    this.name = 'QQRequestApiUnavailableError'
  }
}

export class QQRequestConflictError extends Error {
  constructor() {
    super('request has already been resolved with a different action')
    this.name = 'QQRequestConflictError'
  }
}

export class QQRequestRefreshError extends Error {
  constructor(cause: unknown) {
    super(`QQNT request refresh failed: ${errorText(cause)}`)
    this.name = 'QQRequestRefreshError'
  }
}

export class QQRequestCursorError extends Error {
  constructor() {
    super('invalid request cursor')
    this.name = 'QQRequestCursorError'
  }
}

export class QQRequestResolutionError extends Error {
  constructor(method: string, code: number, message: string) {
    super(`${method}: ${message} (${code})`)
    this.name = 'QQRequestResolutionError'
  }
}

export class QQRequestUnsupportedError extends Error {
  constructor() {
    super('filtered QQ friend requests must be handled in the QQ client')
    this.name = 'QQRequestUnsupportedError'
  }
}

export class QQRequestSessionChangedError extends Error {
  constructor() {
    super('QQNT request session changed during resolution')
    this.name = 'QQRequestSessionChangedError'
  }
}

export class QQFlashTransferError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QQFlashTransferError'
  }
}

type RequestUpdate = { nextStartSeq?: string }

type CachedRequest =
  | { kind: 'friend', source: 'normal', request: QQRequest, raw: Required<Pick<BuddyRequest, 'friendUid' | 'reqTime'>> }
  | { kind: 'friend', source: 'doubt', request: QQRequest, raw: Required<Pick<DoubtBuddyRequest, 'uid' | 'reqTime'>> }
  | {
      kind: 'group-join'
      request: QQRequest
      doubt: boolean
      raw: { seq: string | number, type: number, groupCode: string, postscript: string }
    }

interface MessageMappingContext {
  multiForwardRootId?: string
  multiForwardConversationId?: string
  deferVoicePreparation?: boolean
  sender?: NonNullable<QQMessage['sender']>
  outgoing?: boolean
}

interface MessagePosition {
  id: string
  timestamp: number
  msgSeq?: string
}

interface PreparedVoiceSource {
  path: string
  size: number
  mtimeMs: number
}

interface CallSignalState {
  callId: string
  fingerprint: string
  conversation: QQConversation
  media: QQCallSignalEvent['media']
  signal: QQCallSignalEvent['signal']
}

interface ParsedAVSDKInvite {
  relationId: string
  fromUid: string
  inviteType: number
  action: number
  media: QQCallSignalEvent['media']
  fingerprint: string
  fingerprintDigest: Buffer
}

type AVSDKInviteParseFailure =
  | 'invalid-object'
  | 'invalid-relation'
  | 'invalid-invite-type'
  | 'invalid-from-uid'
  | 'invalid-arg1'
  | 'invalid-arg2'
type AVSDKInviteParseResult =
  | { ok: true, invite: ParsedAVSDKInvite }
  | { ok: false, reason: AVSDKInviteParseFailure }

type CallSignalJob =
  | { kind: 'invite', generation: number, invite: ParsedAVSDKInvite }
  | { kind: 'accept' | 'refuse' | 'logout' | 'ended', generation: number, }
type CallSignalEnqueueResult = { outcome: 'enqueued' | 'coalesced' | 'concurrent' }

export class QQKernelBridge {
  readonly events = new Set<AsyncQueue<QQEvent>>()
  private readonly recentEvents: Array<{ id: string, event: QQEvent }> = []
  private readonly eventIds = new WeakMap<object, string>()
  private readonly replayStates = new WeakMap<AsyncQueue<QQEvent>, { remaining: number, total: number }>()
  private eventSequence = 0
  private callSignalEventWindowStartedAt = 0
  private callSignalEventCount = 0
  private readonly callSignalJobs: CallSignalJob[] = []
  private readonly pendingCallSignalKinds = new Map<CallSignalJob['kind'], number>()
  private callSignalQueueRunning = false
  private callSignalGeneration = 0
  private callSignalCounter = 0n
  private readonly callSignalSecret?: Buffer
  private callSignalProcessEpoch?: Buffer
  private callSignalState?: CallSignalState
  private session?: KernelSession
  private kernel?: KernelModule
  private config?: InitSessionConfig
  private msgService?: ReturnType<KernelSession['getMsgService']>
  private buddyService?: ReturnType<KernelSession['getBuddyService']>
  private profileService?: NonNullable<ReturnType<NonNullable<KernelSession['getProfileService']>>>
  private groupService?: ReturnType<KernelSession['getGroupService']>
  private recentService?: ReturnType<KernelSession['getRecentContactService']>
  private avsdkService?: KernelAVSDKService
  private avatarService?: NonNullable<ReturnType<NonNullable<KernelSession['getAvatarService']>>>
  private packetClient?: QQPacketClient
  private readonly contacts = new Map<string, QQConversation>()
  private readonly pendingBulletins = new Map<string, { resolve: (value: unknown) => void }>()
  private readonly pendingGroupDetails = new Map<string, { resolve: (value: unknown) => void }>()
  private readonly recentContactIds = new Map<string, string>()
  private readonly recentTopMessages = new Map<string, MessagePosition>()
  private recentContactOrder: string[] = []
  private readonly users = new Map<string, {
    id: string, numericId?: string, name: string, avatarUrl?: string, signature?: string
  }>()
  private readonly requests = new Map<string, CachedRequest>()
  private readonly requestResolutionFlights = new Map<string, Promise<QQRequest>>()
  private readonly pendingRequestUpdates = new Map<string, Set<(update: RequestUpdate) => void>>()
  private readonly activeDoubtRequestIds = new Set<string>()
  private readonly activeGroupRequestPages = new Map<boolean, { startSeq: string, token: number }>()
  private readonly consumedGroupRequestPages = new Set<string>()
  private groupRequestPageToken = 0
  private friendRequestSnapshotLoaded = false
  private groupRequestSnapshotLoaded = false
  private friendRequestRefresh?: Promise<void>
  private groupRequestRefresh?: Promise<void>
  private requestRefreshGeneration = 0
  private requestAttachmentGeneration = 0
  private requestCursorSecret?: Buffer
  private readonly seenUsers = new Map<string, {
    id: string, numericId?: string, name: string, avatarUrl?: string, signature?: string
  }>()
  private readonly groups = new Map<string, {
    name: string
    avatarUrl?: string
    participantCount?: number
    selfRole?: MemberPage['members'][number]['role']
  }>()
  private readonly groupMsgMasks = new Map<string, number>()
  private readonly assistantMaterializedGroups = new Set<string>()
  private groupMsgMaskRequest?: Promise<boolean>
  private groupMsgMasksLoaded = false
  private readonly pendingGroupMsgMaskUpdates = new Set<() => void>()
  private readonly avatarCache = new Map<string, QQMedia>()
  private buddySnapshotLoaded = false
  private readonly messages = new Map<string, QQMessage[]>()
  private reactionDefinitions: QQReactionDefinition[] = []
  private readonly reactionByKey = new Map<string, QQReactionDefinition>()
  private readonly reactionAssets = new Map<string, ReactionAsset>()
  private readonly reactionRemoteCache = new Map<string, { bytes: Buffer, version: number }>()
  private readonly reactionAssetMetadata = new Map<string, { meta: ReactionAssetMetadata, resolvedAt: number }>()
  private readonly faceAssetEntries = new Map<string, { entry: FaceAssetEntry, resolvedAt: number }>()
  private readonly faceAssetLookups = new Map<string, Promise<FaceAssetEntry | undefined>>()
  private readonly faceRemoteImages = new Map<string, { url: string, image: FaceAssetImage }>()
  private readonly faceResourceUrlOverrides = new Map<string, string>()
  /** 系统表情作为大表情发送时的宽幅画布尺寸（`<id>_0.png`），不用于行内小图标（`<id>.png`）。 */
  private readonly faceCanvasGeometry = new Map<string, { width: number, height: number }>()
  private localFaceRoots?: { resource?: string, caches: string[] }
  private reactionCatalogPromise?: Promise<void>
  private reactionEventSequence = 0
  private messageEditEventSequence = 0
  private voiceTranscriptEventSequence = 0
  private readonly stickerPacks = new Map<string, QQStickerPack>()
  private readonly stickerPackInfo = new Map<string, MarketStickerPackInfo>()
  private readonly stickers = new Map<string, QQSticker>()
  private readonly stickerMimeTypes = new Map<string, StickerImageMimeType>()
  private readonly favoriteStickerDigests = new Map<string, FavoriteStickerDigest>()
  private readonly favoriteStickerLocalDigests = new Map<string, FavoriteStickerDigest>()
  private readonly favoriteStickerLocalDigestPromises = new Map<string, Promise<FavoriteStickerDigest>>()
  private readonly favoriteStickerStagePromises = new Map<string, Promise<{ path?: string, digest: FavoriteStickerDigest }>>()
  private readonly favoriteStickerMetadata = new Map<string, FavoriteStickerMetadata>()
  private readonly favoriteStickerMetadataPromises = new Map<string, Promise<FavoriteStickerMetadata | undefined>>()
  private favoriteStickerPackPromise?: Promise<QQStickerPack>
  private suppressedMsgInfoUpdateCount = 0
  private suppressedMsgInfoUpdateLoggedAt = 0
  private readonly pendingMessages = new Map<string, ReturnType<typeof deferred<MsgRecord>>>()
  private readonly pendingAcceptances = new Map<string, ReturnType<typeof deferred<void>>>()
  private readonly pendingMinimumStatuses = new Map<string, number>()
  private readonly messageOrigins = new Map<string, string>()
  /** 已被本进程某次发送认领过的 msgId，防止轮询或延迟回包把旧消息误配给新发送。 */
  private readonly claimedSendMessageIds = new Set<string>()
  private readonly robotUids = new Set<string>()
  private robotUinRanges: Array<{ min: bigint, max: bigint }> = []
  private readonly resolvedReplyTargets = new Map<string, string>()
  private readonly pendingForwards: Array<{
    conversationId: string
    startedAt: number
    merged: boolean
    expectedCount: number
    messageIds: Set<string>
    originRequestId?: string
  }> = []
  private readonly pendingUnassigned: Array<PendingSendExpectation & {
    conversationId: string
    pending: ReturnType<typeof deferred<MsgRecord>>
    accepted: ReturnType<typeof deferred<void>>
    sequenceReady?: ReturnType<typeof deferred<void>>
    minimumStatus: number
    startedAt: number
    expectedSequence?: string
    originRequestId?: string
    assignedMessageId?: string
  }> = []
  private readonly pendingReactions = new Map<string, ReturnType<typeof deferred<QQReactionState>>>()
  // QQNT 在回应写入落盘前可能先推送旧快照，短暂保留期望状态防止乐观更新闪烁。
  private readonly pendingReactionDesired = new Map<string, { keys: Set<string>, expiresAt: number }>()
  private readonly pendingGroupProfiles = new Map<string, ReturnType<typeof deferred<void>>>()
  private pendingGroupFilePage?: {
    groupCode: string
    result: ReturnType<typeof deferred<GroupFileListResult>>
  }
  private groupFileQueryTail = Promise.resolve()
  private readonly pendingUserProfiles = new Map<string, ReturnType<typeof deferred<void>>>()
  private readonly userLevels = new Map<string, number>()
  private readonly userQqNumbers = new Map<string, string>()
  private readonly pendingUserLevels = new Map<string, ReturnType<typeof deferred<void>>>()
  private readonly pendingMemberProfiles = new Map<string, ReturnType<typeof deferred<MemberInfo | undefined>>>()
  private readonly pendingMemberPages = new Map<string, ReturnType<typeof deferred<NativeMemberPage>>>()
  private readonly memberScenes = new Map<string, { conversationId: string, lastUsed: number }>()
  private readonly groupProfileAttempts = new Map<string, number>()
  private readonly recentDeletes = new Map<string, number>()
  private readonly missingStickerAssets = new Map<string, number>()
  private readonly marketStickerAssetPromises = new Map<string, Promise<{
    path: string
    encrypted: boolean
    animated: boolean
  }>>()
  private marketStickerDownloadTail = Promise.resolve()
  private unreadBatchState = ''
  private unreadBatchPromise?: Promise<void>
  private readonly unackedIncomingMessages = new Map<string, string>()
  private readonly localLastReadSeq = new Map<string, { messageId?: string, seq?: string, at: number }>()
  private readonly blockedUids = new Set<string>()
  private readonly buddyMeta = new Map<string, { muted?: boolean, pinned?: boolean, pinnedAt?: number, blocked?: boolean }>()
  private friendFolders: QQFolder[] = []
  private readonly pendingBuddyListUpdates = new Set<() => void>()
  private lastFavoriteDigest?: string
  private favoritePollTimer?: NodeJS.Timeout
  private favoriteCheckTimer?: NodeJS.Timeout
  private listenerId?: string
  private buddyListenerId?: string
  private profileListenerId?: string
  private groupListenerId?: string
  private recentListenerId?: string
  private avsdkListenerId?: string
  private readonly pendingRecentListUpdates = new Set<() => void>()
  private listenerRetry?: NodeJS.Timeout
  private avsdkListenerRetry?: NodeJS.Timeout
  private readonly tempPath: string
  private readonly voiceCachePath: string
  private readonly voiceDownloadPath: string
  private readonly flashTransferPath: string
  private readonly voicePreparations = new Map<string, Promise<QQMedia | undefined>>()
  private readonly voiceDownloads = new Map<string, Promise<PreparedVoiceSource | undefined>>()
  private readonly sendTimeoutMs: number
  private readonly userResolveTimeoutMs: number
  private readonly packetClientOptions: QQPacketClientOptions
  private readonly deleteDedupTtlMs: number
  private readonly stickerMissingCacheTtlMs: number
  private readonly marketStickerMimeCacheDir?: string
  private readonly favoriteStickerDigestCacheDir?: string
  private readonly favoriteStickerFileCacheDir?: string
  private readonly favoriteStickerFileCacheMaxBytes: number
  private readonly voiceInputLimitBytes: number
  private readonly reactionNativeStepTimeoutMs: number
  private readonly reactionCatalogLoadTimeoutMs: number

  private readonly mediaGateway?: QQMediaLeaseIssuer
  private readonly callController?: QQCallController

  constructor(options: QQKernelOptions = {}) {
    this.tempPath = options.tempPath ?? join(process.env.TMPDIR ?? '/tmp', 'qqnt-mtproto-bridge')
    this.voiceCachePath = join(this.tempPath, 'voice-cache')
    this.voiceDownloadPath = join(this.tempPath, 'voice-download')
    this.flashTransferPath = join(this.tempPath, 'flash-transfer')
    this.sendTimeoutMs = options.sendTimeoutMs ?? 60_000
    this.userResolveTimeoutMs = options.userResolveTimeoutMs ?? 2_000
    this.packetClientOptions = options.packetClient ?? {}
    this.deleteDedupTtlMs = options.deleteDedupTtlMs ?? DELETE_DEDUP_TTL_MS
    this.stickerMissingCacheTtlMs = options.stickerMissingCacheTtlMs ?? STICKER_MISSING_CACHE_TTL_MS
    this.voiceInputLimitBytes = options.voiceInputLimitBytes ?? MAX_VOICE_INPUT_BYTES
    if (!Number.isSafeInteger(this.voiceInputLimitBytes) || this.voiceInputLimitBytes <= 0) {
      throw new Error('voice input limit must be a positive integer')
    }
    this.reactionNativeStepTimeoutMs = options.reactionNativeStepTimeoutMs ?? REACTION_NATIVE_STEP_TIMEOUT_MS
    this.reactionCatalogLoadTimeoutMs = options.reactionCatalogLoadTimeoutMs ?? REACTION_CATALOG_LOAD_TIMEOUT_MS
    if (!Number.isSafeInteger(this.reactionNativeStepTimeoutMs) || this.reactionNativeStepTimeoutMs <= 0) {
      throw new Error('reaction native step timeout must be a positive integer')
    }
    if (!Number.isSafeInteger(this.reactionCatalogLoadTimeoutMs) || this.reactionCatalogLoadTimeoutMs <= 0) {
      throw new Error('reaction catalog load timeout must be a positive integer')
    }
    this.marketStickerMimeCacheDir = options.marketStickerMimeCacheDir === false
      || (options.marketStickerMimeCacheDir === undefined && Boolean(process.env.VITEST))
      ? undefined
      : options.marketStickerMimeCacheDir ?? join(dirname(logPath), 'sticker-mime')
    this.favoriteStickerDigestCacheDir = options.favoriteStickerDigestCacheDir === false
      || (options.favoriteStickerDigestCacheDir === undefined && Boolean(process.env.VITEST))
      ? undefined
      : options.favoriteStickerDigestCacheDir ?? join(dirname(logPath), 'sticker-digest')
    this.favoriteStickerFileCacheDir = options.favoriteStickerFileCacheDir === false
      || (options.favoriteStickerFileCacheDir === undefined && Boolean(process.env.VITEST))
      ? undefined
      : options.favoriteStickerFileCacheDir ?? join(dirname(logPath), 'sticker-cache')
    this.favoriteStickerFileCacheMaxBytes = options.favoriteStickerFileCacheMaxBytes
      ?? FAVORITE_STICKER_FILE_CACHE_MAX_BYTES
    if (!Number.isSafeInteger(this.favoriteStickerFileCacheMaxBytes) || this.favoriteStickerFileCacheMaxBytes <= 0) {
      throw new Error('favorite sticker file cache size limit must be a positive integer')
    }
    this.mediaGateway = options.mediaGateway
    this.callController = options.callController
    try {
      this.requestCursorSecret = randomBytes(32)
      this.callSignalSecret = randomBytes(CALL_SIGNAL_SECRET_BYTES)
      this.callSignalProcessEpoch = randomBytes(CALL_SIGNAL_PROCESS_EPOCH_BYTES)
    } catch {}
    mkdirSync(this.tempPath, { recursive: true })
    this.clearVoiceCache()
    this.pruneFlashTransferFiles()
    observeAVSDKActions((payload) => this.onObservedCallAction(payload))
  }

  get status() {
    return {
      ready: Boolean(this.session),
      selfUin: this.config?.selfUin,
      selfUid: this.config?.selfUid,
      flashTransferSupported: true,
    }
  }

  get voiceInputLimit(): number {
    return this.voiceInputLimitBytes
  }

  async createFlashTransfer(
    manifest: QQFlashTransferManifest,
    body: Readable,
  ): Promise<QQFlashTransferResult> {
    const directory = join(this.flashTransferPath, `${Date.now()}-${randomUUID()}`)
    const reader = new FramedUploadReader(body)
    const staged: Array<{
      file: FlashTransferFileSpec
      source: 'upload' | 'uploaded' | 'qq-media'
      path?: string
      sha1State?: Buffer[]
    }> = []
    let uploadIndex = 0
    let stage = 'staging input'
    try {
      await mkdir(directory, { recursive: true })
      for (const [index, file] of manifest.files.entries()) {
        const name = safeFlashTransferName(file.name)
        if (file.source === 'qq-media') {
          const hashes = flashTransferRemoteHashes(file.locator, file.size)
          staged.push({
            source: 'qq-media',
            file: {
              fileUuid: randomUUID(), fileIndex: index + 1, name, size: file.size,
              md5: hashes.md5, sha1: hashes.sha1, formatCode: flashTransferFormatCode(name),
            },
          })
          continue
        }
        if (file.source === 'uploaded') {
          staged.push({
            source: 'uploaded',
            file: {
              fileUuid: randomUUID(), fileIndex: index + 1, name, size: file.size,
              md5: file.md5.toLowerCase(), sha1: file.sha1.toLowerCase(),
              formatCode: flashTransferFormatCode(name),
            },
          })
          continue
        }
        const fileDirectory = join(directory, String(index).padStart(4, '0'))
        await mkdir(fileDirectory)
        const path = join(fileDirectory, name)
        await pipeline(
          Readable.from(verifiedFlashTransferFile(reader.media(uploadIndex++), file.size, file.name)),
          createWriteStream(path, { flags: 'wx' }),
        )
        const hashes = await hashFlashTransferPath(path, file.size)
        staged.push({
          source: 'upload', path, sha1State: hashes.sha1State,
          file: {
            fileUuid: randomUUID(), fileIndex: index + 1, name, size: file.size,
            md5: hashes.md5, sha1: hashes.sha1, formatCode: flashTransferFormatCode(name),
          },
        })
      }
      await reader.finish()
      const config = this.requireConfig()
      const packetClient = this.packetClientForSession()
      const files = staged.map((item) => item.file)
      stage = 'creating fileset'
      const fileset = await packetClient.applyFlashTransferFileset({
        name: manifest.name?.trim() || files[0]!.name,
        files,
        uploader: {
          uin: config.selfUin,
          uid: config.selfUid,
          nickname: this.users.get(config.selfUid)?.name?.trim() || 'QQ用户',
        },
      })
      stage = 'committing file metadata'
      await packetClient.commitFlashTransferFiles(fileset, files)
      stage = 'preparing fileset'
      await packetClient.completeFlashTransferFileset(fileset)
      for (const item of staged) {
        stage = `preparing ${item.file.name}`
        const prepared = await packetClient.prepareFlashTransferUpload(fileset, item.file)
        if (item.source === 'qq-media' && prepared.rkey) {
          throw new QQFlashTransferError(
            `QQ remote media cannot be reused without downloading it: ${item.file.name}`,
          )
        }
        if (item.source === 'uploaded' && prepared.rkey) {
          throw new QQFlashTransferError(
            `QQ preflight-uploaded media was not found by Flash Transfer: ${item.file.name}`,
          )
        }
        if (prepared.rkey) {
          if (!item.path || !item.sha1State) {
            throw new QQFlashTransferError(`QQ flash transfer upload source is missing: ${item.file.name}`)
          }
          stage = `uploading ${item.file.name}`
          await packetClient.uploadFlashTransferFile(
            item.file,
            prepared,
            createReadStream(item.path),
            item.sha1State,
          )
        }
        stage = `applying ${item.file.name}`
        await packetClient.applyFlashTransferUpload(fileset, item.file, prepared)
      }
      stage = 'finalizing fileset'
      await packetClient.setFlashTransferFilesetReady(fileset)
      return {
        fileSetId: fileset.fileSetId,
        shareLink: fileset.shareLink,
        ...(fileset.expiresAt ? { expiresAt: fileset.expiresAt } : {}),
      }
    } catch (error) {
      if (error instanceof QQFlashTransferError) throw error
      throw new QQFlashTransferError(
        `QQ flash transfer ${stage} failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  issueMediaLease(callId: unknown): PCMMediaLease {
    const state = this.callSignalState
    if (!this.mediaGateway || this.mediaGateway.isRunning === false)
      throw new QQMediaLeaseUnavailableError()
    if (
      typeof callId !== 'string' ||
      !state ||
      state.signal === 'ended' ||
      state.callId !== callId
    ) {
      throw new QQMediaLeaseAuthorizationError()
    }
    return this.mediaGateway.issueLease({ callId: state.callId })
  }

  async controlCall(callId: unknown, operation: QQCallOperation): Promise<void> {
    const state = this.callSignalState
    if (typeof callId !== 'string' || !state || state.callId !== callId || state.signal === 'ended') {
      throw new QQCallControlAuthorizationError()
    }
    if (!this.callController) throw new QQCallControlUnavailableError()
    log('info', `QQ renderer call control start operation=${operation}`)
    try {
      await this.callController.control(operation)
    } catch {
      throw new QQCallControlUnavailableError()
    }
    const signal = operation === 'accept'
      ? 'accept-requested'
      : operation === 'reject' ? 'refuse-requested' : 'logout-requested'
    if (state.signal === 'incoming'
      || (state.signal === 'accept-requested' && signal === 'logout-requested')) {
      state.signal = signal
      this.dispatchCallSignal(signal)
    }
    log('info', `QQ renderer call control complete operation=${operation}`)
  }

  attach(kernel: KernelModule, session: KernelSession, config: InitSessionConfig,
  ): void {
    this.detach()
    this.clearVoiceCache()
    log('info', `bridge attach start selfUin=${config.selfUin} selfUid=${config.selfUid} listenerConstructors=msg:${Boolean(kernel.NodeIKernelMsgListener)},buddy:${Boolean(kernel.NodeIKernelBuddyListener)},group:${Boolean(kernel.NodeIKernelGroupListener)},recent:${Boolean(kernel.NodeIKernelRecentContactListener)}`)
    // 切换账号重新初始化时清空上一个账号的缓存状态。
    this.contacts.clear()
    this.recentContactIds.clear()
    this.recentTopMessages.clear()
    this.recentContactOrder = []
    this.users.clear()
    this.requests.clear()
    this.requestResolutionFlights.clear()
    this.activeDoubtRequestIds.clear()
    this.activeGroupRequestPages.clear()
    this.consumedGroupRequestPages.clear()
    this.resolveRequestUpdates()
    this.requestRefreshGeneration++
    this.requestAttachmentGeneration++
    this.friendRequestRefresh = undefined
    this.groupRequestRefresh = undefined
    this.friendRequestSnapshotLoaded = false
    this.groupRequestSnapshotLoaded = false
    this.seenUsers.clear()
    this.robotUids.clear()
    this.robotUinRanges = []
    this.groups.clear()
    this.groupMsgMasks.clear()
    this.assistantMaterializedGroups.clear()
    this.groupMsgMaskRequest = undefined
    this.groupMsgMasksLoaded = false
    this.resolveGroupMsgMaskUpdates()
    this.avatarCache.clear()
    this.resolvedReplyTargets.clear()
    this.groupProfileAttempts.clear()
    this.recentDeletes.clear()
    this.callSignalEventWindowStartedAt = 0
    this.callSignalEventCount = 0
    this.callSignalJobs.splice(0)
    this.pendingCallSignalKinds.clear()
    this.callSignalQueueRunning = false
    this.callSignalState = undefined
    this.missingStickerAssets.clear()
    this.unreadBatchState = ''
    this.unreadBatchPromise = undefined
    this.unackedIncomingMessages.clear()
    this.localLastReadSeq.clear()
    this.blockedUids.clear()
    this.buddyMeta.clear()
    this.friendFolders = []
    this.resolveBuddyListUpdates()
    this.lastFavoriteDigest = undefined
    this.messages.clear()
    this.messageOrigins.clear()
    this.reactionDefinitions = []
    this.reactionByKey.clear()
    this.reactionAssets.clear()
    this.reactionRemoteCache.clear()
    this.reactionAssetMetadata.clear()
    this.faceAssetEntries.clear()
    this.faceAssetLookups.clear()
    this.faceRemoteImages.clear()
    this.faceResourceUrlOverrides.clear()
    this.faceCanvasGeometry.clear()
    this.localFaceRoots = undefined
    this.reactionCatalogPromise = undefined
    this.stickerPacks.clear()
    this.stickerPackInfo.clear()
    this.stickers.clear()
    this.stickerMimeTypes.clear()
    this.favoriteStickerDigests.clear()
    this.favoriteStickerLocalDigests.clear()
    this.favoriteStickerLocalDigestPromises.clear()
    this.favoriteStickerStagePromises.clear()
    this.favoriteStickerMetadata.clear()
    this.favoriteStickerMetadataPromises.clear()
    this.favoriteStickerPackPromise = undefined
    this.suppressedMsgInfoUpdateCount = 0
    this.suppressedMsgInfoUpdateLoggedAt = 0
    this.buddySnapshotLoaded = false
    this.kernel = kernel
    this.session = session
    this.config = config
    this.loadMarketStickerMimeCache()
    this.loadFavoriteStickerDigestCache()
    mkdirSync(this.stagingPath(), { recursive: true })
    this.users.set(config.selfUid, {
      id: config.selfUid,
      numericId: config.selfUin,
      name: config.selfUin,
    })
    this.seenUsers.set(config.selfUid, {
      id: config.selfUid,
      numericId: config.selfUin,
      name: config.selfUin,
    })
    try {
      this.registerListeners()
      this.startFavoriteStickerPoll()
      log('info', `bridge attach complete selfUin=${config.selfUin}`)
      void this.initializePlatformData()
    } catch (error) {
      log('error', 'initial native listener registration failed; scheduling retry', error)
      this.scheduleListenerRegistration()
    }
  }

  detach(): void {
    this.callSignalGeneration++
    this.callSignalJobs.splice(0)
    this.pendingCallSignalKinds.clear()
    this.callSignalQueueRunning = false
    this.revokeCurrentCallMediaLeases()
    this.callSignalState = undefined
    if (this.listenerRetry) clearTimeout(this.listenerRetry)
    if (this.avsdkListenerRetry) clearTimeout(this.avsdkListenerRetry)
    if (this.favoritePollTimer) clearInterval(this.favoritePollTimer)
    if (this.favoriteCheckTimer) clearTimeout(this.favoriteCheckTimer)
    this.listenerRetry = undefined
    this.avsdkListenerRetry = undefined
    this.favoritePollTimer = undefined
    this.favoriteCheckTimer = undefined
    this.resolveRecentListUpdates()
    this.resolveBuddyListUpdates()
    this.resolveRequestUpdates()
    this.requests.clear()
    this.requestResolutionFlights.clear()
    this.activeDoubtRequestIds.clear()
    this.requestRefreshGeneration++
    this.requestAttachmentGeneration++
    this.friendRequestRefresh = undefined
    this.groupRequestRefresh = undefined
    this.friendRequestSnapshotLoaded = false
    this.groupRequestSnapshotLoaded = false
    this.resolveGroupMsgMaskUpdates()
    const msgService = this.msgService
    const buddyService = this.buddyService
    const profileService = this.profileService
    const groupService = this.groupService
    const recentService = this.recentService
    const avsdkService = this.avsdkService
    if (this.listenerId || this.buddyListenerId || this.profileListenerId || this.groupListenerId || this.recentListenerId || this.avsdkListenerId) {
      log('info', `bridge detach listeners msg=${this.listenerId ?? ''} buddy=${this.buddyListenerId ?? ''} profile=${this.profileListenerId ?? ''} group=${this.groupListenerId ?? ''} recent=${this.recentListenerId ?? ''} avsdk=${this.avsdkListenerId ?? ''}`)
    }
    if (msgService && this.listenerId) safeRemoveListener('message', this.listenerId, () => msgService.removeKernelMsgListener(this.listenerId!))
    if (buddyService && this.buddyListenerId) safeRemoveListener('buddy', this.buddyListenerId, () => buddyService.removeKernelBuddyListener(this.buddyListenerId!))
    if (profileService && this.profileListenerId) safeRemoveListener('profile', this.profileListenerId, () => profileService.removeKernelProfileListener(this.profileListenerId!))
    if (groupService && this.groupListenerId) safeRemoveListener('group', this.groupListenerId, () => groupService.removeKernelGroupListener(this.groupListenerId!))
    if (recentService?.removeKernelRecentContactListener && this.recentListenerId) {
      safeRemoveListener('recent', this.recentListenerId, () => recentService.removeKernelRecentContactListener!(this.recentListenerId!))
    }
    if (avsdkService && this.avsdkListenerId) {
      safeRemoveListener('avsdk', this.avsdkListenerId, () => avsdkService.removeKernelAVSDKListener(this.avsdkListenerId!))
    }
    if (groupService) {
      for (const scene of this.memberScenes.keys()) this.destroyMemberScene(groupService, scene)
    }
    this.memberScenes.clear()
    this.listenerId = this.buddyListenerId = this.profileListenerId = this.groupListenerId = undefined
    this.avsdkListenerId = undefined
    this.msgService = undefined
    this.buddyService = undefined
    this.profileService = undefined
    this.groupService = undefined
    this.recentService = undefined
    this.avsdkService = undefined
    this.avatarService = undefined
    this.packetClient = undefined
    this.session = undefined
    this.recentEvents.splice(0)
    this.recentDeletes.clear()
    this.missingStickerAssets.clear()
    for (const pending of this.pendingMessages.values()) pending.reject(new Error('QQNT session detached'))
    for (const accepted of this.pendingAcceptances.values()) accepted.resolve()
    for (const item of this.pendingUnassigned) {
      item.pending.reject(new Error('QQNT session detached'))
      item.accepted.resolve()
      item.sequenceReady?.resolve()
    }
    this.pendingMessages.clear()
    this.pendingAcceptances.clear()
    this.pendingMinimumStatuses.clear()
    this.pendingForwards.splice(0)
    this.pendingUnassigned.splice(0)
    this.claimedSendMessageIds.clear()
    for (const pending of this.pendingReactions.values()) pending.reject(new Error('QQNT session detached'))
    this.pendingReactions.clear()
    this.pendingReactionDesired.clear()
    for (const pending of this.pendingGroupProfiles.values()) pending.reject(new Error('QQNT session detached'))
    this.pendingGroupProfiles.clear()
    this.pendingGroupFilePage?.result.reject(new Error('QQNT session detached'))
    this.pendingGroupFilePage = undefined
    for (const pending of this.pendingUserProfiles.values()) pending.reject(new Error('QQNT session detached'))
    this.pendingUserProfiles.clear()
    for (const pending of this.pendingMemberPages.values()) pending.reject(new Error('QQNT session detached'))
    this.pendingMemberPages.clear()
    for (const pending of this.pendingMemberProfiles.values()) pending.reject(new Error('QQNT session detached'))
    this.pendingMemberProfiles.clear()
    this.reactionAssets.clear()
    this.reactionRemoteCache.clear()
    this.reactionAssetMetadata.clear()
    this.faceAssetEntries.clear()
    this.faceAssetLookups.clear()
    this.faceRemoteImages.clear()
    this.faceResourceUrlOverrides.clear()
    this.faceCanvasGeometry.clear()
    this.localFaceRoots = undefined
    this.clearVoiceCache()
  }

  subscribe(lastEventId?: string): AsyncQueue<QQEvent> {
    const queue = new AsyncQueue<QQEvent>()
    this.events.add(queue)
    if (lastEventId) {
      const cursor = this.recentEvents.findIndex((item) => item.id === lastEventId)
      const available = cursor >= 0 ? this.recentEvents.slice(cursor + 1) : this.recentEvents
      const replay = cursor >= 0 ? available : available.slice(-STALE_CURSOR_REPLAY_LIMIT)
      const dropped = available.length - replay.length
      log(cursor >= 0 ? 'info' : 'warn', `event replay requested lastEventId=${JSON.stringify(lastEventId)} cursorFound=${cursor >= 0} replay=${replay.length} dropped=${dropped} buffered=${this.recentEvents.length}`)
      if (replay.length) this.replayStates.set(queue, { remaining: replay.length, total: replay.length })
      for (const item of replay) queue.push(item.event)
    }
    return queue
  }

  eventId(event: QQEvent): string | undefined {
    return this.eventIds.get(event)
  }

  consumeReplayEvent(queue: AsyncQueue<QQEvent>): { index: number, total: number, last: boolean } | undefined {
    const replay = this.replayStates.get(queue)
    if (!replay?.remaining) return undefined
    const index = replay.total - replay.remaining + 1
    replay.remaining--
    const last = replay.remaining === 0
    if (last) this.replayStates.delete(queue)
    return { index, total: replay.total, last }
  }

  unsubscribe(queue: AsyncQueue<QQEvent>): void {
    this.events.delete(queue)
    this.replayStates.delete(queue)
    queue.close()
  }

  async refreshContacts(): Promise<void> {
    const session = this.requireSession()
    const recentService = session.getRecentContactService()
    let recentError: unknown
    if (recentService.getRecentContactList) {
      log('info', 'native API start name=getRecentContactList')
      // `getRecentContactList` 仅返回确认状态，完整会话列表通过 listener 异步下发。
      const recentListUpdate = this.waitForRecentListUpdate(1_500)
      try {
        const loaded = await recentService.getRecentContactList()
        log('info', `native API complete name=getRecentContactList result=${loaded.result} err=${JSON.stringify(loaded.errMsg)}`)
        if (loaded.result !== 0) {
          recentListUpdate.cancel()
          log('warn', `getRecentContactList did not load the full dialog list: ${loaded.errMsg} (${loaded.result})`)
        } else {
          await recentListUpdate.promise
        }
      } catch (error) {
        recentListUpdate.cancel()
        log('error', 'full recent contact refresh failed; using cached infos', error)
      }
    }
    log('info', 'native API start name=getRecentContactsSnapshot')
    try {
      // 不带 limit 的 `getRecentContactListSync` 仅返回约 8-10 条 UI 缓存，需优先调用 `getRecentContactListSyncLimit`。
      const snapshot = recentService.getRecentContactListSyncLimit?.(500)
        ?? recentService.getRecentContactListSync?.()
      if (snapshot?.errCode === 0) {
        this.consumeRecentContactList(snapshot.sortedContactList, snapshot.changedList)
        log('info', `native API complete name=getRecentContactListSync contacts=${snapshot.changedList.length} ordered=${snapshot.sortedContactList.length}`)
      } else {
        log('info', 'native API fallback name=getRecentContactInfos')
        const recent = await recentService.getRecentContactInfos()
        log('info', `native API complete name=getRecentContactInfos result=${recent.result} err=${JSON.stringify(recent.errMsg)} contacts=${recent.relation.length}`)
        if (recent.result !== 0) throw new Error(`getRecentContactInfos: ${recent.errMsg} (${recent.result})`)
        for (const item of recent.relation) this.upsertRecent(item)
      }
    } catch (error) {
      recentError = error
    }
    await Promise.allSettled([
      this.requestBuddyList(),
      this.requestGroupList(),
      ...(!this.groupMsgMasksLoaded ? [this.requestGroupMsgMask()] : []),
    ])
    log('info', `contact refresh complete dialogs=${this.contacts.size} users=${this.users.size} groups=${this.groups.size}`)
    if (recentError) throw recentError
  }

  async getDialogs(
    cursor?: string, limit = 100, afterId?: string,
  ): Promise<{
    conversations: QQConversation[]
    nextCursor?: string
    total: number
  }> {
    // 首次拉取时等待群消息屏蔽状态回调，确保群助手内的群能立即归位。
    if (!this.groupMsgMasksLoaded) {
      await withTimeout(this.requestGroupMsgMask(), 2_500, 'QQ group message mask refresh timed out')
        .catch((error) => log('error', 'group message mask refresh failed; using cache', error))
    }
    if (!this.contacts.size) {
      await withTimeout(this.refreshContacts(), 5_000, 'QQ dialog refresh timed out')
        .catch((error) => log('error', 'dialog refresh failed; using cache', error))
    }
    const orderedIds = new Set(this.recentContactOrder)
    const dialogs = [
      ...this.recentContactOrder.flatMap((id) => {
        const conversation = this.contacts.get(id)
        return conversation ? [conversation] : []
      }),
      ...[...this.contacts.values()].filter((conversation) => !orderedIds.has(conversation.id)),
    ]
    const afterIndex = afterId ? dialogs.findIndex((dialog) => dialog.id === afterId) : -1
    const offset = afterId ? afterIndex < 0 ? 0 : afterIndex + 1 : parseCursor(cursor)
    const selected = dialogs.slice(offset, offset + clamp(limit, 1, 500))
    const hydrated = await mapConcurrent(selected, 8, (conversation) => this.hydrateRecentTopMessage(conversation))
    await this.refreshUnreadMarkers(hydrated)
    const page = await mapConcurrent(hydrated, 8, async (conversation) => {
      if (conversation.chatType === CHAT_GROUP && isFallbackTitle(conversation.title, conversation.peerUin || conversation.peerUid)) {
        await this.ensureGroupProfile(conversation.peerUin || conversation.peerUid).catch((error) =>
          log('error', `group profile fallback failed group=${conversation.peerUin || conversation.peerUid}`, error))
      }
      const current = this.contacts.get(conversation.id) ?? conversation
      return this.withConversationAvatar(current, false)
    })
    return {
      conversations: page,
      nextCursor: offset + page.length < dialogs.length ? String(offset + page.length) : undefined,
      total: dialogs.length,
    }
  }

  async getContacts(
    cursor?: string, limit = 500,
  ): Promise<{
    users: Array<{ id: string, numericId?: string, name: string, signature?: string, avatar?: QQMedia, bot?: true }>
    nextCursor?: string
  }> {
    // `getBuddyList` 触发后通过 `onBuddyListChange` 异步下发完整好友列表。
    for (let attempt = 0; !this.buddySnapshotLoaded && attempt < 10; attempt++) {
      try {
        await withTimeout(this.requestBuddyList(), 2_000, 'QQ buddy refresh timed out')
      } catch {}
      if (!this.buddySnapshotLoaded) await new Promise((resolve) => setTimeout(resolve, 250))
    }
    this.enrichBuddyNames()
    const all = [...this.users.values()].sort((left, right) => {
      if (left.id === this.config?.selfUid) return -1
      if (right.id === this.config?.selfUid) return 1
      return left.name.localeCompare(right.name)
    })
    const offset = parseCursor(cursor)
    const selected = all.slice(offset, offset + clamp(limit, 1, 1_000))
    const users = await mapConcurrent(selected, 4, async (user) => ({
      ...user,
      name: firstUsefulTitle(user.id, user.name, user.numericId, user.id),
      avatar: await this.userAvatar(user.id, false),
      ...this.robotField(user.id, user.numericId),
    }))
    return { users, nextCursor: offset + users.length < all.length ? String(offset + users.length) : undefined }
  }

  async getRequests(
    kind?: QQRequestKind, cursor?: string, limit = REQUEST_PAGE_LIMIT,
  ): Promise<QQRequestPage> {
    if (kind !== undefined && kind !== 'friend' && kind !== 'group-join') {
      throw new Error('invalid request kind')
    }
    const buddyAvailable = Boolean(this.buddyService?.getBuddyReq || this.buddyService?.getDoubtBuddyReq)
    const groupAvailable = Boolean(this.groupService?.getSingleScreenNotifies)
    if ((kind === 'friend' && !buddyAvailable) || (kind === 'group-join' && !groupAvailable) ||
      (!kind && !buddyAvailable && !groupAvailable)) throw new QQRequestApiUnavailableError()
    const needsRefresh = kind === 'friend'
      ? !this.friendRequestSnapshotLoaded
      : kind === 'group-join'
        ? !this.groupRequestSnapshotLoaded
        : (buddyAvailable && !this.friendRequestSnapshotLoaded) ||
          (groupAvailable && !this.groupRequestSnapshotLoaded)
    if (needsRefresh) {
      try {
        await this.refreshRequests(kind)
      } catch (error) {
        if (error instanceof QQRequestApiUnavailableError || error instanceof QQRequestRefreshError) throw error
        if (!this.hasRequestSnapshot(kind, buddyAvailable, groupAvailable)) {
          throw new QQRequestRefreshError(error)
        }
        log('error', 'QQNT request refresh failed; using cached snapshot', error)
      }
    }
    const scope = kind ?? 'all'
    const afterId = decodeRequestCursor(cursor, scope, this.requestCursorSecret)
    const requests = [...this.requests.values()]
      .map((item) => item.request)
      .filter((request) => !kind || request.kind === kind)
      .filter((request) => !afterId || request.id > afterId)
      .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    const selected = requests.slice(0, clamp(limit, 1, 500))
    const last = selected.at(-1)
    return {
      requests: selected,
      nextCursor: last && requests.length > selected.length
        ? encodeRequestCursor(scope, last.id, this.requestCursorSecret)
        : undefined,
    }
  }

  private hasRequestSnapshot(
    kind: QQRequestKind | undefined, buddyAvailable: boolean, groupAvailable: boolean,
  ): boolean {
    if (kind === 'friend') return this.friendRequestSnapshotLoaded
    if (kind === 'group-join') return this.groupRequestSnapshotLoaded
    return (!buddyAvailable || this.friendRequestSnapshotLoaded) &&
      (!groupAvailable || this.groupRequestSnapshotLoaded)
  }

  async resolveRequest(id: string, action: 'accept' | 'reject'): Promise<QQRequest> {
    const inFlight = this.requestResolutionFlights.get(id)
    if (inFlight) {
      await inFlight
      return this.resolveRequest(id, action)
    }
    const resolution = this.resolveRequestOnce(id, action)
    this.requestResolutionFlights.set(id, resolution)
    try {
      return await resolution
    } finally {
      if (this.requestResolutionFlights.get(id) === resolution) {
        this.requestResolutionFlights.delete(id)
      }
    }
  }

  /** Accepts an official group-invite card (bizsrc=qun.invite) via its notify seq. */
  async acceptGroupInvite(invite: QQGroupInvite): Promise<void> {
    if (!/^\d+$/.test(invite.groupCode) || !/^\d+$/.test(invite.msgSeq)) {
      throw new Error('invalid group invite')
    }
    const method = this.groupService?.operateSysNotify
    if (!method) throw new QQRequestApiUnavailableError()
    let result: unknown
    try {
      result = await method.call(this.groupService, false, {
        operateType: 1,
        targetMsg: { seq: invite.msgSeq, type: 1, groupCode: invite.groupCode, postscript: ' ' },
      })
    } catch (error) {
      if (error instanceof QQRequestApiUnavailableError) throw error
      throw new QQRequestResolutionError('operateSysNotify', -1, 'native request rejected')
    }
    // 开启入群审核的群会以非 0 返回码上报“待审核”，但邀请已被提交，
    // 仅记录返回值，不当作失败（与 NapCat 的处理一致）。
    log('info', `group invite accept submitted group=${invite.groupCode} seq=${invite.msgSeq} result=${JSON.stringify(result)}`)
  }

  private async resolveRequestOnce(id: string, action: 'accept' | 'reject'): Promise<QQRequest> {
    if (!id || (action !== 'accept' && action !== 'reject')) throw new Error('invalid request resolution')
    const cached = this.requests.get(id)
    if (!cached) throw new Error('request not found')
    const attachmentGeneration = this.requestAttachmentGeneration
    const targetStatus: QQRequestStatus = action === 'accept' ? 'accepted' : 'rejected'
    if (cached.request.status !== 'pending') {
      if (cached.request.status === targetStatus) return cached.request
      throw new QQRequestConflictError()
    }
    if (cached.kind === 'friend') {
      if (cached.source === 'doubt') throw new QQRequestUnsupportedError()
      const method = this.buddyService?.approvalFriendRequest
      if (!method) throw new QQRequestApiUnavailableError()
      let result: unknown
      try {
        result = await method.call(this.buddyService, {
          friendUid: cached.raw.friendUid,
          reqTime: cached.raw.reqTime,
          accept: action === 'accept',
        })
      } catch (error) {
        if (error instanceof QQRequestApiUnavailableError || error instanceof QQRequestSessionChangedError || error instanceof QQRequestResolutionError) throw error
        throw new QQRequestResolutionError('approvalFriendRequest', -1, 'native request rejected')
      }
      assertNativeRequestResolutionSuccess('approvalFriendRequest', result)
    } else {
      const method = this.groupService?.operateSysNotify
      if (!method) throw new QQRequestApiUnavailableError()
      let result: unknown
      try {
        result = await method.call(this.groupService, cached.doubt, {
          operateType: action === 'accept' ? 1 : 2,
          targetMsg: cached.raw,
        })
      } catch (error) {
        if (error instanceof QQRequestApiUnavailableError || error instanceof QQRequestSessionChangedError || error instanceof QQRequestResolutionError) throw error
        throw new QQRequestResolutionError('operateSysNotify', -1, 'native request rejected')
      }
      assertNativeRequestResolutionSuccess('operateSysNotify', result)
    }
    if (attachmentGeneration !== this.requestAttachmentGeneration || this.requests.get(id) !== cached) {
      throw new QQRequestSessionChangedError()
    }
    cached.request = { ...cached.request, status: targetStatus }
    this.dispatch({ type: 'request', request: cached.request })
    return cached.request
  }

  getConversation(id: string): QQConversation {
    const known = this.contacts.get(id)
    if (known) return known
    const { chatType, peerUid } = parseConversationId(id)
    return this.mergeConversation({
      id, kind: chatType === CHAT_GROUP ? 'group' : 'direct', title: peerUid,
      peerUid, peerUin: chatType === CHAT_GROUP ? peerUid : '', chatType,
    })
  }

  getConversationDetails(id: string): Promise<QQConversation> {
    return this.withConversationAvatar(this.getConversation(id))
  }

  async resolveConversation(chatType: 1 | 2, numericId: string): Promise<QQConversation> {
    if (chatType === CHAT_GROUP) this.assistantMaterializedGroups.delete(numericId)
    const known = [...this.contacts.values()].find((item) => item.chatType === chatType && item.peerUin === numericId)
    if (known) {
      if (chatType === CHAT_GROUP && !known.selfRole) {
        await this.ensureGroupProfile(numericId).catch((error) =>
          log('error', `group profile resolve failed group=${numericId}`, error))
      }
      return this.withConversationAvatar(this.contacts.get(known.id) ?? known)
    }
    if (chatType === CHAT_GROUP) {
      const created: QQConversation = {
        id: conversationId(CHAT_GROUP, numericId), kind: 'group', title: numericId,
        peerUid: numericId, peerUin: numericId, chatType: CHAT_GROUP,
        groupMsgMask: this.groupMsgMasks.get(numericId),
      }
      this.mergeConversation(created)
      await this.ensureGroupProfile(numericId).catch((error) =>
        log('error', `group profile resolve failed group=${numericId}`, error))
      return this.withConversationAvatar(this.contacts.get(created.id) ?? created)
    }
    const buddy = [...this.users.values(), ...this.seenUsers.values()]
      .find((user) => user.numericId === numericId || user.id === numericId)
    if (buddy) {
      const created: QQConversation = {
        id: conversationId(CHAT_C2C, buddy.id), kind: 'direct', title: buddy.name || numericId,
        peerUid: buddy.id, peerUin: buddy.numericId ?? numericId, chatType: CHAT_C2C,
      }
      this.mergeConversation(created)
      return this.withConversationAvatar(created)
    }
    const peerUid = await this.resolveUserId(numericId)
    const created: QQConversation = {
      id: conversationId(CHAT_C2C, peerUid), kind: 'direct', title: numericId,
      peerUid, peerUin: numericId, chatType: CHAT_C2C,
    }
    this.mergeConversation(created)
    return this.withConversationAvatar(created)
  }

  async getHistory(conversation: QQConversation, query: HistoryQuery = {}): Promise<HistoryPage> {
    if (query.beforeSeq) return this.historyBySequence(conversation, query.beforeSeq, clamp(query.limit ?? 50, 1, 200))
    const service = this.requireMsgService()
    const limit = clamp(query.limit ?? 50, 1, 200)
    const anchor = query.beforeId ?? query.afterId ?? query.cursor ?? '0'
    const peer = contact(conversation)
    const initial = !query.beforeId && !query.afterId && !query.cursor
    const unreadSeq = query.aroundUnreadSeq || (initial && !query.latest ? conversation.firstUnread?.msgSeq : undefined)
    let response: { result: number, errMsg: string, msgList: MsgRecord[] }
    const primaryName = unreadSeq && service.getMsgsBySeqAndCount
      ? 'getMsgsBySeqAndCount(unread)'
      : initial
      ? conversation.chatType === CHAT_GROUP && service.getAioFirstViewLatestMsgs
        ? 'getAioFirstViewLatestMsgs'
        : service.getMsgsIncludeSelf ? 'getMsgsIncludeSelf' : service.getLatestDbMsgs ? 'getLatestDbMsgs' : 'getMsgs'
      : service.getMsgsIncludeSelf ? 'getMsgsIncludeSelf' : 'getMsgs'
    log('info', `native API start name=${primaryName} conversation=${conversation.id} anchor=${anchor} limit=${limit} after=${Boolean(query.afterId)}`)
    try {
      if (unreadSeq && service.getMsgsBySeqAndCount) {
        response = await this.unreadHistory(service, conversation, unreadSeq, limit)
      } else if (initial && conversation.chatType === CHAT_GROUP && service.getAioFirstViewLatestMsgs) {
        response = await this.firstViewHistory(service, conversation, limit)
      } else if (initial) {
        response = await this.latestHistoryFallback(service, peer, limit)
      } else {
        const count = service.getMsgsIncludeSelf ? Math.min(200, limit + 1) : limit
        response = await withTimeout(
          retryHistoryCall(() => service.getMsgsIncludeSelf
            ? service.getMsgsIncludeSelf(peer, anchor, count, !query.afterId)
            : service.getMsgs(peer, anchor, count, !query.afterId)),
          5_000,
          'QQ history request timed out',
        )
        if (service.getMsgsIncludeSelf) {
          response = { ...response, msgList: response.msgList.filter((record) => record.msgId !== anchor).slice(0, limit) }
        }
      }
      // 部分 QQNT 版本虽然导出了 `getLatestDbMsgs` 但返回未初始化错误，回退到等价的 `getMsgs(peer, "0", ...)`。
      if (initial && response.result !== 0) {
        log('info', `native API fallback name=getMsgs conversation=${conversation.id} previousResult=${response.result}`)
        response = await withTimeout(
          service.getMsgs(peer, '0', limit, true),
          450,
          'QQ history fallback request timed out',
        )
      }
    } catch (error) {
      if (!initial) throw error
      log('error', `QQ history request failed; using cache conversation=${conversation.id}`, error)
      response = { result: 0, errMsg: '', msgList: [] }
    }
    const exhausted = response.result === QQ_NO_MORE_MSG_RESULT
    if (response.result !== 0 && !exhausted) {
      if (!query.beforeId && !query.afterId && !query.cursor) {
        const cached = this.messages.get(conversation.id) ?? []
        return { messages: cached.slice(-limit).reverse() }
      }
      throw new Error(`getMsgs: ${response.errMsg} (${response.result})`)
    }
    log('info', `native API complete name=history conversation=${conversation.id} result=${response.result} err=${JSON.stringify(response.errMsg)} messages=${response.msgList.length} exhausted=${exhausted}`)
    const { messages, mapped } = await this.mapHistoryRecords(conversation, response.msgList)
    if (!messages.length && !query.beforeId && !query.afterId && !query.cursor) {
      const cached = this.messages.get(conversation.id) ?? []
      return { messages: cached.slice(-limit).reverse() }
    }
    const last = response.msgList.at(-1)
    return { messages, nextCursor: !exhausted && mapped === limit ? last?.msgId : undefined }
  }

  /**
   * 按 msgSeq 向更早方向读取一页（含 `beforeSeq`），并返回原始记录覆盖的 seq 区间。
   * 区间在过滤撤回记录之前计算，调用方据此确认区间内缺失的 seq 无需再次拉取。
   */
  private async historyBySequence(
    conversation: QQConversation,
    beforeSeq: string,
    limit: number,
  ): Promise<HistoryPage> {
    if (!/^\d+$/.test(beforeSeq) || beforeSeq === '0') throw new Error(`invalid beforeSeq: ${beforeSeq}`)
    const service = this.requireMsgService()
    if (!service.getMsgsBySeqAndCount) throw new Error('getMsgsBySeqAndCount is unavailable in this QQNT build')
    const peer = contact(conversation)
    log('info', `native API start name=getMsgsBySeqAndCount(history) conversation=${conversation.id} beforeSeq=${beforeSeq} limit=${limit}`)
    const response = await withTimeout(
      retryHistoryCall(() => service.getMsgsBySeqAndCount!(peer, beforeSeq, limit, true, true)),
      5_000,
      'QQ history request timed out',
    )
    log('info', `native API complete name=getMsgsBySeqAndCount(history) conversation=${conversation.id} result=${response.result} err=${JSON.stringify(response.errMsg)} records=${response.msgList.length}`)
    if (response.result !== 0) throw new Error(`getMsgsBySeqAndCount: ${response.errMsg} (${response.result})`)
    const upper = BigInt(beforeSeq)
    const sequences = response.msgList
      .map((record) => record.msgSeq)
      .filter((value): value is string => typeof value === 'string' && /^\d+$/.test(value))
      .map((value) => BigInt(value))
      .filter((value) => value > 0n && value <= upper)
    const { messages } = await this.mapHistoryRecords(conversation, response.msgList)
    if (!sequences.length) return { messages }
    const min = sequences.reduce((left, right) => left < right ? left : right)
    const max = sequences.reduce((left, right) => left > right ? left : right)
    return { messages, sequenceRange: { min: String(min), max: String(max) } }
  }

  /** 映射一页原始记录；`mapped` 是去掉空白占位消息之前的条数，用于判断是否还有下一页。 */
  private async mapHistoryRecords(
    conversation: QQConversation,
    records: readonly MsgRecord[],
  ): Promise<{ messages: QQMessage[], mapped: number }> {
    const visibleRecords = records.filter((record) => !isRecalledRecord(record))
    await this.resolveReplyTargets(visibleRecords)
    await this.resolveGrayTipUsers(visibleRecords)
    await Promise.all(visibleRecords.map((record) => this.enrichGroupMessageSender(record)))
    const mapped = await mapConcurrent(visibleRecords, 8, async (record) => {
      const message = await this.mapMessagePrepared(record)
      // `MsgRecord` 仅包含回应计数，总数 <= 3 时顺带拉取前 3 个回应用户供客户端预览。
      const total = message.reactionContext?.reactions.reduce((sum, reaction) => sum + reaction.count, 0) ?? 0
      if (record.chatType === CHAT_GROUP && message.reactionContext && total > 0 && total <= 3) {
        message.reactionContext = await this.withReactionActors(
          conversation, record, message.reactionContext, 3,
        )
      }
      return message
    })
    const messages = mapped.filter((message) => {
      if (isBlankPlaceholderMessage(message)) {
        log('info', `blank message dropped id=${message.id} conversation=${conversation.id} source=history`)
        return false
      }
      return true
    })
    for (const message of messages) this.rememberMessage(message)
    return { messages, mapped: mapped.length }
  }

  async getGroupFiles(
    conversation: QQConversation,
    query: { folderId?: string, cursor?: string, limit?: number } = {},
  ): Promise<QQGroupFilePage> {
    if (conversation.chatType !== CHAT_GROUP) throw new Error('QQ group files are only available for group conversations')
    const service = this.requireSession().getRichMediaService()
    if (!service.getGroupFileList) throw new Error('QQNT group file listing is unavailable')
    const startIndex = parseGroupFileCursor(query.cursor)
    const limit = clamp(query.limit ?? 100, 1, 200)
    return this.withGroupFileQueryLock(async () => {
      const groupCode = conversation.peerUin || conversation.peerUid
      const pending = deferred<GroupFileListResult>()
      const pendingPage = { groupCode, result: pending }
      this.pendingGroupFilePage = pendingPage
      try {
        // `getGroupFileList` 仅返回请求序号，结果通过 `onGroupFileInfoUpdate` 回调下发。
        service.getGroupFileList!(conversation.peerUin || conversation.peerUid, {
          sortType: 1,
          fileCount: limit,
          startIndex,
          sortOrder: 2,
          showOnlinedocFolder: 0,
          ...(query.folderId ? { folderId: query.folderId } : {}),
        })
        const result = await withTimeout(
          pending.promise,
          5_000,
          `QQ group file listing timed out: ${conversation.id}`,
        )
        if (result.retCode !== 0) {
          throw new Error(`QQNT group file listing failed: ${result.clientWording || result.retMsg || result.retCode}`)
        }
        const peerUid = groupCode
        return {
          items: result.item.reduce<QQGroupFilePage['items']>((items, item) => {
            if (item.folderInfo) {
              const folder = item.folderInfo
              items.push({
                type: 'folder' as const,
                id: folder.folderId,
                parentId: folder.parentFolderId || query.folderId || '',
                name: folder.folderName,
                createTime: folder.createTime,
                modifyTime: folder.modifyTime,
                creatorId: folder.createUin,
                creatorName: folder.creatorName,
                fileCount: folder.totalFileCount,
              })
              return items
            }
            if (!item.fileInfo) return items
            const file = item.fileInfo
            const size = safeNonNegativeNumber(file.fileSize)
            const locator: QQMediaLocator = {
              messageId: `group-file:${file.fileId}`,
              elementId: file.elementId || file.fileModelId || file.fileId,
              chatType: CHAT_GROUP,
              peerUid,
              kind: 'file',
              fileName: file.fileName,
              fileSize: file.fileSize,
              fileUuid: file.fileId,
              fileBizId: file.busId,
              md5: normalizeNativeHash(file.md5),
              sha: normalizeNativeHash(file.sha),
              sha3: normalizeNativeHash(file.sha3),
            }
            items.push({
              type: 'file' as const,
              id: file.fileId,
              parentId: file.parentFolderId || query.folderId || '',
              name: file.fileName,
              size,
              uploadTime: file.uploadTime,
              modifyTime: file.modifyTime,
              ...(file.deadTime > 0 ? { expiresAt: file.deadTime } : {}),
              downloadCount: file.downloadTimes,
              uploaderId: file.uploaderUin,
              uploaderName: file.uploaderName,
              busId: file.busId,
              media: {
                id: `group-file:${peerUid}:${file.fileId}`,
                kind: 'file' as const,
                name: file.fileName,
                size,
                locator,
              },
            })
            return items
          }, []),
          ...(!result.isEnd && result.nextIndex > startIndex
            ? { nextCursor: String(result.nextIndex) }
            : {}),
          ...(result.allFileCount >= 0 ? { total: result.allFileCount } : {}),
        }
      } finally {
        if (this.pendingGroupFilePage === pendingPage) this.pendingGroupFilePage = undefined
      }
    })
  }

  private async withGroupFileQueryLock<T>(callback: () => Promise<T>): Promise<T> {
    const previous = this.groupFileQueryTail.catch(() => undefined)
    let release!: () => void
    this.groupFileQueryTail = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      return await callback()
    } finally {
      release()
    }
  }

  private async latestHistoryFallback(
    service: ReturnType<KernelSession['getMsgService']>,
    peer: ReturnType<typeof contact>,
    limit: number,
  ): Promise<{ result: number, errMsg: string, msgList: MsgRecord[] }> {
    const request = service.getMsgsIncludeSelf
      ? () => service.getMsgsIncludeSelf!(peer, '0', limit, true)
      : service.getLatestDbMsgs
        ? () => service.getLatestDbMsgs!(peer, limit)
        : () => service.getMsgs(peer, '0', limit, true)
    return withTimeout(retryHistoryCall(request), 2_000, 'QQ history request timed out')
  }

  private async firstViewHistory(
    service: ReturnType<KernelSession['getMsgService']>,
    conversation: QQConversation,
    limit: number,
  ): Promise<{ result: number, errMsg: string, msgList: MsgRecord[] }> {
    const peer = contact(conversation)
    const started = Date.now()
    // 对齐 QQ ChatStore：并发请求本地首屏缓存与远端历史，仅当本地缓存已凑满整屏且无需继续拉取时直接采用。
    const local = retryHistoryCall(() => service.getAioFirstViewLatestMsgs!(peer, limit))
    const remote = retryHistoryCall(() => service.getMsgsIncludeSelf
      ? service.getMsgsIncludeSelf(peer, '0', limit, true)
      : service.getMsgs(peer, '0', limit, true))
    const settledLocal = local.then(
      (value) => ({ source: 'local' as const, value }),
      (error) => ({ source: 'local' as const, error }),
    )
    const settledRemote = remote.then(
      (value) => ({ source: 'remote' as const, value }),
      (error) => ({ source: 'remote' as const, error }),
    )
    const first = await withTimeout(
      Promise.race([settledLocal, settledRemote]),
      450,
      'QQ first-screen history request timed out',
    )
    if (
      first.source === 'local'
      && 'value' in first
      && first.value.result === 0
      && first.value.msgList.length >= limit
      && !first.value.needContinueGetMsg
    ) {
      log('info', `native API complete name=firstViewRace conversation=${conversation.id} source=local durationMs=${Date.now() - started} messages=${first.value.msgList.length}`)
      return first.value
    }
    const remoteResult = first.source === 'remote' ? first : await withTimeout(
      settledRemote,
      Math.max(1, 450 - (Date.now() - started)),
      'QQ first-screen remote history request timed out',
    )
    if ('error' in remoteResult) throw remoteResult.error
    log('info', `native API complete name=firstViewRace conversation=${conversation.id} source=remote durationMs=${Date.now() - started} messages=${remoteResult.value.msgList.length}`)
    return remoteResult.value
  }

  async getMessage(conversation: QQConversation, id: string): Promise<QQMessage | null> {
    const record = await this.getMessageRecord(conversation, id)
    if (!record) return null
    await this.resolveReplyTargets([record])
    await this.resolveGrayTipUsers([record])
    const message = await this.mapMessagePrepared(record)
    this.rememberMessage(message)
    return message
  }

  async markRead(
    conversation: QQConversation,
    target: string | { messageId?: string, markAll?: boolean },
  ): Promise<QQMarkReadResult> {
    const service = this.requireMsgService()
    const messageId = typeof target === 'string' ? target : target.messageId
    const markAll = typeof target === 'string' ? false : Boolean(target.markAll || !messageId)
    const knownSeq = messageId ? this.findCachedMessageSeq(conversation.id, messageId) : undefined
    const echoEntry = { messageId: markAll ? '__ALL__' : messageId, seq: knownSeq, at: Date.now() }
    this.localLastReadSeq.set(conversation.id, echoEntry)

    const clearEcho = () => {
      if (this.localLastReadSeq.get(conversation.id) === echoEntry) {
        this.localLastReadSeq.delete(conversation.id)
      }
    }

    let result: { result: number, errMsg: string }
    const peer = contact(conversation)
    const fallbackMessageId = messageId ?? this.contacts.get(conversation.id)?.lastMessage?.id ?? this.recentTopMessages.get(conversation.id)?.id
    if (markAll && service.setMsgRead) {
      log('info', `native API start name=setMsgRead conversation=${conversation.id}`)
      try {
        result = await withTimeout(service.setMsgRead(peer), 5_000, 'QQ mark-read request timed out')
      } catch (error) {
        clearEcho()
        throw error
      }
      if (result.result !== 0) {
        clearEcho()
        throw new Error(`setMsgRead: ${result.errMsg} (${result.result})`)
      }
      log('info', `native API complete name=setMsgRead conversation=${conversation.id}`)
    } else {
      if (!service.setSpecificMsgReadAndReport) {
        clearEcho()
        throw new Error('QQNT does not expose setSpecificMsgReadAndReport')
      }
      if (!fallbackMessageId) {
        clearEcho()
        return { ok: true, unreadCount: 0, firstUnread: null }
      }
      log('info', `native API start name=setSpecificMsgReadAndReport conversation=${conversation.id} message=${fallbackMessageId}`)
      try {
        result = await withTimeout(
          service.setSpecificMsgReadAndReport(peer, fallbackMessageId),
          5_000,
          'QQ mark-read request timed out',
        )
      } catch (error) {
        clearEcho()
        throw error
      }
      const idempotentMissing = result.result === 4 && /Data Not Existed/i.test(result.errMsg)
      if (!idempotentMissing && result.result !== 0) {
        clearEcho()
        throw new Error(`setSpecificMsgReadAndReport: ${result.errMsg} (${result.result})`)
      }
      if (idempotentMissing) {
        log('info', `native API idempotent name=setSpecificMsgReadAndReport conversation=${conversation.id} message=${fallbackMessageId} result=${result.result} err=${JSON.stringify(result.errMsg)}`)
      } else {
        log('info', `native API complete name=setSpecificMsgReadAndReport conversation=${conversation.id} message=${fallbackMessageId}`)
      }
    }

    const current = this.contacts.get(conversation.id)
    const latestId = current?.lastMessage?.id ?? this.recentTopMessages.get(conversation.id)?.id
    const isFullRead = markAll || !fallbackMessageId || !latestId || fallbackMessageId === latestId
    this.unreadBatchState = ''
    this.unreadBatchPromise = undefined
    if (isFullRead) {
      this.unackedIncomingMessages.delete(conversation.id)
      if (current && ((current.unreadCount ?? 0) > 0 || current.unreadMark || (current.unreadMentions?.count ?? 0) > 0)) {
        this.mergeConversation({
          ...current,
          unreadCount: 0,
          unreadMark: false,
          unreadMentions: { count: 0 },
          firstUnread: undefined,
          readInboxMaxMessage: undefined,
        })
      }
      return { ok: true, unreadCount: 0, readMessageId: fallbackMessageId, firstUnread: null }
    }

    // 部分已读：不直接把未读数清零，向 QQNT 查询最新消息盒子未读数与首条未读位点。
    if (service.getABatchOfContactMsgBoxInfo) {
      try {
        const box = await withTimeout(
          service.getABatchOfContactMsgBoxInfo([peer]),
          1_500,
          'QQ partial mark-read refresh timed out',
        )
        const info = box.result === 0
          ? box.contactMsgBoxInfos.find((entry) => entry.contact.chatType === peer.chatType && entry.contact.peerUid === peer.peerUid)
          : undefined
        if (info) {
          const unreadCount = Number(info.unreadCnt) || 0
          const marker = info.firstUnreadMsgInfo
          const firstUnread = unreadCount > 0 && marker?.msgSeq && marker.msgSeq !== '0' ? marker : undefined
          if (current) {
            this.mergeConversation({
              ...current,
              unreadCount,
              unreadMark: false,
              firstUnread,
              readInboxMaxMessage: unreadCount > 0 ? current.readInboxMaxMessage : undefined,
            })
          }
          if (unreadCount === 0) this.unackedIncomingMessages.delete(conversation.id)
          return { ok: true, unreadCount, readMessageId: fallbackMessageId, firstUnread: firstUnread ?? null }
        }
      } catch (error) {
        log('warn', `partial mark-read unread refresh failed conversation=${conversation.id}`, error)
      }
    }
    return { ok: true, unreadCount: current?.unreadCount, readMessageId: fallbackMessageId, firstUnread: current?.firstUnread ?? null }
  }

  async setGroupMsgMask(groupCode: string, mask: GroupMsgMask): Promise<void> {
    const groupService = this.requireGroupService()
    const method = groupService.setGroupMsgMask
    if (!method) throw new Error('QQNT does not expose setGroupMsgMask')
    log('info', `native API start name=setGroupMsgMask group=${groupCode} mask=${mask}`)
    const result = await method.call(groupService, groupCode, mask)
    log('info', `native API complete name=setGroupMsgMask group=${groupCode} mask=${mask} result=${result.result} err=${JSON.stringify(result.errMsg)}`)
    if (result.result !== 0) {
      throw new Error(`setGroupMsgMask: ${result.errMsg} (${result.result})`)
    }
    this.updateGroupMsgMask(groupCode, mask, false)
  }

  async updateConversationState(id: string, patch: QQConversationStateUpdate): Promise<QQConversation> {
    const conversation = this.getConversation(id)
    const peer = contact(conversation)
    const updates: Partial<QQConversation> = {}

    if (patch.groupMsgMask !== undefined) {
      if (conversation.chatType !== CHAT_GROUP) {
        throw new Error('groupMsgMask is only supported for group conversations')
      }
      await this.setGroupMsgMask(conversation.peerUin || conversation.peerUid, patch.groupMsgMask as GroupMsgMask)
      updates.groupMsgMask = patch.groupMsgMask
    }

    if (patch.muted !== undefined) {
      if (conversation.chatType !== CHAT_C2C) {
        throw new Error('muted is only supported for direct conversations; use groupMsgMask for groups')
      }
      const buddyService = this.requireBuddyService()
      if (!buddyService.setMsgNotify) throw new Error('QQNT does not expose setMsgNotify')
      const result = await buddyService.setMsgNotify(conversation.peerUid, patch.muted)
      if (result && typeof result.result === 'number' && result.result !== 0) {
        throw new Error(`setMsgNotify: ${result.errMsg} (${result.result})`)
      }
      const prevMeta = this.buddyMeta.get(conversation.peerUid) ?? {}
      this.buddyMeta.set(conversation.peerUid, { ...prevMeta, muted: patch.muted })
      updates.muted = patch.muted
    }

    if (patch.pinned !== undefined) {
      const recentService = this.recentService ?? this.requireSession().getRecentContactService()
      let handled = false
      if (recentService?.setContactListTop) {
        const result = await recentService.setContactListTop(patch.pinned, [{
          chatType: conversation.chatType,
          uin: conversation.peerUin || '',
          uid: conversation.peerUid,
          groupCode: conversation.chatType === CHAT_GROUP ? (conversation.peerUin || conversation.peerUid) : '',
        }])
        if (result && typeof result.result === 'number' && result.result !== 0) {
          throw new Error(`setContactListTop: ${result.errMsg} (${result.result})`)
        }
        handled = true
      } else if (conversation.chatType === CHAT_GROUP && this.requireGroupService().setTop) {
        const result = await this.requireGroupService().setTop!(conversation.peerUin || conversation.peerUid, patch.pinned)
        if (result && typeof result.result === 'number' && result.result !== 0) {
          throw new Error(`group.setTop: ${result.errMsg} (${result.result})`)
        }
        handled = true
      } else if (conversation.chatType === CHAT_C2C && this.requireBuddyService().setTop) {
        const result = await this.requireBuddyService().setTop!(conversation.peerUid, patch.pinned)
        if (result && typeof result.result === 'number' && result.result !== 0) {
          throw new Error(`buddy.setTop: ${result.errMsg} (${result.result})`)
        }
        handled = true
      }
      if (!handled) throw new Error('QQNT does not expose pin/top API for this conversation')
      updates.pinned = patch.pinned
      updates.pinnedAt = patch.pinned ? Math.floor(Date.now() / 1000) : 0
    }

    if (patch.unreadMark !== undefined) {
      const msgService = this.requireMsgService()
      if (!msgService.setMarkUnreadFlag) throw new Error('QQNT does not expose setMarkUnreadFlag')
      const result = await msgService.setMarkUnreadFlag(peer, patch.unreadMark)
      if (result && typeof result === 'object' && typeof result.result === 'number' && result.result !== 0) {
        throw new Error(`setMarkUnreadFlag: ${result.errMsg} (${result.result})`)
      }
      updates.unreadMark = patch.unreadMark
    }

    if (patch.draft !== undefined) {
      const msgService = this.requireMsgService()
      if (patch.draft === null || !patch.draft.text) {
        if (!msgService.deleteDraft) throw new Error('QQNT does not expose deleteDraft')
        const result = await msgService.deleteDraft(peer)
        if (result && typeof result.result === 'number' && result.result !== 0) {
          throw new Error(`deleteDraft: ${result.errMsg} (${result.result})`)
        }
        updates.draft = null
      } else {
        if (!msgService.setDraft) throw new Error('QQNT does not expose setDraft')
        const elements: MsgElement[] = []
        if (patch.draft.replyToSeq) {
          elements.push({
            elementType: 7,
            elementId: '',
            replyElement: {
              replayMsgId: '0',
              replayMsgSeq: patch.draft.replyToSeq,
              sourceMsgTextElems: [],
              replyMsgRevokeType: 0,
              sourceMsgIsIncPic: false,
              sourceMsgExpired: false,
            },
          })
        }
        elements.push({
          elementType: 1,
          elementId: '',
          textElement: { content: patch.draft.text, atType: 0, atUid: '', atTinyId: '', atNtUid: '' },
        })
        const result = await msgService.setDraft(peer, elements)
        if (result && typeof result.result === 'number' && result.result !== 0) {
          throw new Error(`setDraft: ${result.errMsg} (${result.result})`)
        }
        updates.draft = {
          text: patch.draft.text,
          ...(patch.draft.replyToSeq ? { replyToSeq: patch.draft.replyToSeq } : {}),
          date: Math.floor(Date.now() / 1000),
        }
      }
    }

    const latest = this.contacts.get(conversation.id) ?? conversation
    if (!Object.keys(updates).length) return latest
    if (conversation.chatType === CHAT_GROUP && !this.contacts.has(conversation.id)) {
      return { ...latest, ...updates }
    }
    return this.mergeConversation({ ...latest, ...updates })
  }

  async setMemberRole(
    conversation: QQConversation,
    userId: string,
    role: 'administrator' | 'member',
  ): Promise<void> {
    if (conversation.chatType !== CHAT_GROUP) throw new Error('member roles are only supported for group conversations')
    const uid = await this.resolveUserId(userId)
    const groupService = this.requireGroupService()
    const method = groupService.modifyMemberRole
    if (!method) throw new Error('QQNT does not expose modifyMemberRole')
    const nativeRole = role === 'administrator' ? MEMBER_ADMIN : 2
    const groupCode = conversation.peerUin || conversation.peerUid
    log('info', `native API start name=modifyMemberRole group=${groupCode} user=${uid} role=${nativeRole}`)
    const result = await method.call(groupService, groupCode, uid, nativeRole)
    log('info', `native API complete name=modifyMemberRole group=${groupCode} user=${uid} role=${nativeRole} result=${result.result} err=${JSON.stringify(result.errMsg)}`)
    if (result.result !== 0) {
      throw new Error(`modifyMemberRole: ${result.errMsg} (${result.result})`)
    }
  }

  /** 发送戳一戳，并在原生 listener 未推送时主动轮询补发灰条通知（`faceType 5` 或 `busiId 1061`）。 */
  async sendPoke(
    conversation: QQConversation,
    userId: string,
    count = 1,
  ): Promise<QQPokeResult> {
    if (conversation.chatType !== CHAT_C2C && conversation.chatType !== CHAT_GROUP) {
      throw new Error('QQ pokes are only supported in friend and group conversations')
    }
    const requested = Math.trunc(count)
    if (!Number.isFinite(requested) || requested < 1 || requested > QQ_POKE_MAX_COUNT) {
      throw new Error(`QQ poke count must be between 1 and ${QQ_POKE_MAX_COUNT}`)
    }
    const target = userId?.trim() ? await this.resolveUserId(userId) : conversation.peerUid
    if (!target) throw new Error('QQ poke target user id is required')
    const targetUin = await this.resolvePokeUin(
      target,
      target === conversation.peerUid ? conversation.peerUin : undefined,
    )
    const peerUin = await this.requireProtocolPeerUin(conversation)
    const client = this.packetClientForSession()
    const startedAt = Math.floor(Date.now() / 1000)
    log('info', `protocol API start name=SendPoke conversation=${conversation.id} target=${target} count=${requested}`)
    for (let index = 0; index < requested; index++) {
      if (index > 0) await new Promise((resolve) => setTimeout(resolve, POKE_INTERVAL_MS))
      await client.poke(conversation.chatType as 1 | 2, peerUin, targetUin)
    }
    log('info', `protocol API accepted name=SendPoke conversation=${conversation.id} target=${target} count=${requested}`)
    const notice = await this.waitForPokeNotice(conversation, startedAt)
    if (notice && !(this.messages.get(conversation.id) ?? []).some((item) => item.id === notice.id)) {
      this.rememberMessage(notice)
      this.dispatch({ type: 'message', conversation, message: notice })
      log('info', `poke notice published conversation=${conversation.id} message=${notice.id}`)
    }
    return { count: requested, ...(notice ? { message: notice } : {}) }
  }

  private async resolvePokeUin(uid: string, known?: string): Promise<string> {
    if (known && /^\d+$/.test(known)) return known
    const trimmed = uid?.trim()
    if (!trimmed) throw new Error('QQ poke target user id is required')
    if (/^\d+$/.test(trimmed)) return trimmed
    const cached = this.users.get(trimmed)?.numericId
      ?? this.seenUsers.get(trimmed)?.numericId
    if (cached && /^\d+$/.test(cached)) return cached
    const converted = await retryTransientInvalidArgument(
      () => this.requireSession().getUixConvertService().getUin(new Set([trimmed])),
    )
    const uin = converted.uinInfo.get(trimmed)
    if (!uin || !/^\d+$/.test(uin)) {
      throw new Error(`QQ user ${trimmed} could not be resolved to a UIN`)
    }
    return uin
  }

  private async waitForPokeNotice(
    conversation: QQConversation,
    startedAt: number,
  ): Promise<QQMessage | undefined> {
    const service = this.requireMsgService()
    const deadline = Date.now() + POKE_NOTICE_TIMEOUT_MS
    while (Date.now() < deadline) {
      const response = await withTimeout(
        Promise.resolve().then(() => service.getLatestDbMsgs
          ? service.getLatestDbMsgs(contact(conversation), 20)
          : service.getMsgs(contact(conversation), '0', 20, true)),
        2_000,
        'QQ poke notice lookup timed out',
      ).catch((error) => {
        log('error', `poke notice lookup failed conversation=${conversation.id}`, error)
        return { result: -1, errMsg: '', msgList: [] as MsgRecord[] }
      })
      const record = response.msgList.find((item) =>
        Number(item.msgTime) >= startedAt - 2 && isPokeNoticeRecord(item))
      if (record) return this.mapMessagePrepared(record)
      await new Promise((resolve) => setTimeout(resolve, POKE_NOTICE_POLL_INTERVAL_MS))
    }
    log('warn', `QQ poke notice was not confirmed conversation=${conversation.id}`)
    return undefined
  }

  async moderateMember(
    conversation: QQConversation,
    userId: string,
    action: 'mute' | 'unmute' | 'kick',
    untilDate = 0,
    rejectAddRequest = false,
    reason = '',
  ): Promise<void> {
    if (conversation.chatType !== CHAT_GROUP) throw new Error('member moderation is only supported for group conversations')
    const uid = await this.resolveUserId(userId)
    const groupService = this.requireGroupService()
    const groupCode = conversation.peerUin || conversation.peerUid
    if (action === 'kick') {
      const method = groupService.kickMember
      if (!method) throw new Error('QQNT does not expose kickMember')
      const response = await method.call(groupService, groupCode, [uid], rejectAddRequest, reason)
      if (isNativeFailureResult(response)) {
        throw new Error(`kickMember: ${response.errMsg} (${response.result})`)
      }
      if (typeof response?.errCode === 'number' && response.errCode !== 0) {
        throw new Error(`kickMember: ${response.errMsg || 'native request failed'} (${response.errCode})`)
      }
      const rejected = response?.resultList?.find((item) => item.uid === uid) ?? response?.resultList?.[0]
      if (rejected && rejected.result !== 0) {
        throw new Error(`kickMember: ${response?.errMsg || 'member was not removed'} (${rejected.result})`)
      }
      return
    }
    const method = groupService.setMemberShutUp
    if (!method) throw new Error('QQNT does not expose setMemberShutUp')
    const timestamp = action === 'mute' ? Math.max(0, Math.trunc(untilDate)) : 0
    const result = await method.call(groupService, groupCode, [{ uid, timeStamp: timestamp }])
    if (result.result !== 0) throw new Error(`setMemberShutUp: ${result.errMsg} (${result.result})`)
  }

  async setUserBlocked(userId: string, blocked: boolean): Promise<void> {
    if (!userId) throw new Error('user id is required')
    const service = this.requireBuddyService()
    if (!service.setBlock) throw new Error('QQNT does not expose setBlock')
    let uin = /^\d+$/.test(userId)
      ? userId
      : this.users.get(userId)?.numericId ?? this.seenUsers.get(userId)?.numericId
    if (!uin || !/^\d+$/.test(uin)) {
      const converted = await retryTransientInvalidArgument(
        () => this.requireSession().getUixConvertService().getUin(new Set([userId])),
      )
      uin = converted.uinInfo.get(userId)
      if (uin && uin !== userId) this.rememberSeenUser({ id: userId, numericId: uin, name: userId })
    }
    if (!uin || !/^\d+$/.test(uin)) throw new Error(`QQ user ${userId} could not be resolved to a UIN`)
    await service.setBlock(Number(uin), blocked)
    if (!/^\d+$/.test(userId)) this.updateBlockedUid(userId, blocked, false)
  }

  async getBlockedUsers(): Promise<string[]> {
    await this.ensureBuddySnapshotLoaded()
    const service = this.requireBuddyService()
    if (!this.blockedUids.size && service.isBlocked) {
      for (const uid of this.users.keys()) {
        if (uid === this.config?.selfUid) continue
        try {
          if (service.isBlocked(uid)) this.blockedUids.add(uid)
        } catch {}
      }
    }
    return [...this.blockedUids]
  }

  async getFolders(): Promise<QQFolder[]> {
    await this.ensureBuddySnapshotLoaded()
    return this.friendFolders.map((folder) => ({ ...folder, memberIds: [...folder.memberIds] }))
  }

  async upsertFolder(input: { id?: string, title: string, memberIds: string[] }): Promise<QQFolder> {
    const title = input.title.trim()
    if (!title) throw new Error('folder title is required')
    const service = this.requireBuddyService()
    await this.ensureBuddySnapshotLoaded()
    const desiredMembers = [...new Set(input.memberIds.filter((uid) => uid && uid !== this.config?.selfUid))]

    let target: QQFolder | undefined
    if (input.id !== undefined) {
      const categoryId = Number(input.id)
      if (!Number.isInteger(categoryId) || categoryId < 0) throw new Error(`invalid folder id: ${input.id}`)
      target = this.friendFolders.find((folder) => folder.id === String(categoryId))
      if (!target) throw new Error(`folder not found: ${input.id}`)
      if (target.title !== title && service.renameCategory) {
        const result = await service.renameCategory(categoryId, title)
        if (result && typeof result.result === 'number' && result.result !== 0) {
          throw new Error(`renameCategory: ${result.errMsg} (${result.result})`)
        }
      }
    } else {
      if (!service.addCategory) throw new Error('QQNT does not expose addCategory')
      const beforeIds = new Set(this.friendFolders.map((folder) => folder.id))
      const result = await service.addCategory(title)
      if (result && typeof result.result === 'number' && result.result !== 0) {
        throw new Error(`addCategory: ${result.errMsg} (${result.result})`)
      }
      await this.refreshBuddySnapshot()
      target = this.friendFolders.find((folder) => !beforeIds.has(folder.id) && folder.title === title)
        ?? this.friendFolders.find((folder) => !beforeIds.has(folder.id))
        ?? this.friendFolders.find((folder) => folder.title === title)
      if (!target) throw new Error(`created folder could not be resolved: ${title}`)
    }

    const categoryId = Number(target.id)
    const currentSet = new Set(target.memberIds)
    const desiredSet = new Set(desiredMembers)
    const added = desiredMembers.filter((uid) => !currentSet.has(uid))
    const removed = target.system ? [] : target.memberIds.filter((uid) => !desiredSet.has(uid))
    if ((added.length || removed.length) && !service.setBatchBuddyCategory) {
      throw new Error('QQNT does not expose setBatchBuddyCategory')
    }
    if (added.length) {
      const result = await service.setBatchBuddyCategory!(added, categoryId)
      if (result && typeof result.result === 'number' && result.result !== 0) {
        throw new Error(`setBatchBuddyCategory: ${result.errMsg} (${result.result})`)
      }
    }
    if (removed.length) {
      const result = await service.setBatchBuddyCategory!(removed, 0)
      if (result && typeof result.result === 'number' && result.result !== 0) {
        throw new Error(`setBatchBuddyCategory: ${result.errMsg} (${result.result})`)
      }
    }
    await this.refreshBuddySnapshot()
    return this.friendFolders.find((folder) => folder.id === target!.id)
      ?? { ...target, title, memberIds: desiredMembers }
  }

  async deleteFolder(id: string): Promise<void> {
    const categoryId = Number(id)
    if (!Number.isInteger(categoryId) || categoryId < 0) throw new Error(`invalid folder id: ${id}`)
    if (categoryId === 0) throw new Error('default friend folder cannot be deleted')
    const service = this.requireBuddyService()
    if (!service.delCategory) throw new Error('QQNT does not expose delCategory')
    const result = await service.delCategory(categoryId)
    if (result && typeof result.result === 'number' && result.result !== 0) {
      throw new Error(`delCategory: ${result.errMsg} (${result.result})`)
    }
    await this.refreshBuddySnapshot()
  }

  async reorderFolders(folderIds: string[]): Promise<void> {
    const service = this.requireBuddyService()
    if (!service.resortCategory) throw new Error('QQNT does not expose resortCategory')
    await this.ensureBuddySnapshotLoaded()
    const byId = new Map(this.friendFolders.map((folder) => [folder.id, folder]))
    const ordered: Array<{ categoryId: number, categroyName: string }> = []
    const seen = new Set<string>()
    for (const id of folderIds) {
      if (seen.has(id)) continue
      const folder = byId.get(id)
      if (!folder) continue
      seen.add(id)
      ordered.push({ categoryId: Number(folder.id), categroyName: folder.title })
    }
    for (const folder of this.friendFolders) {
      if (seen.has(folder.id)) continue
      ordered.push({ categoryId: Number(folder.id), categroyName: folder.title })
    }
    if (!ordered.length) return
    const result = await service.resortCategory(ordered)
    if (result && typeof result.result === 'number' && result.result !== 0) {
      throw new Error(`resortCategory: ${result.errMsg} (${result.result})`)
    }
    await this.refreshBuddySnapshot()
  }

  private async hydrateRecentTopMessage(conversation: QQConversation): Promise<QQConversation> {
    const target = this.recentTopMessages.get(conversation.id)
    if (!target || conversation.lastMessage?.id === target.id) return conversation
    if (conversation.lastMessage && compareMessagePosition(conversation.lastMessage, target) >= 0) {
      return conversation
    }
    try {
      const message = await this.getMessage(conversation, target.id)
      if (!message) {
        log('warn', `recent top message unavailable conversation=${conversation.id} message=${target.id}`)
        return conversation
      }
      const latest = latestMessage(conversation.lastMessage, message)
      return latest === conversation.lastMessage
        ? conversation
        : this.mergeConversation({ ...conversation, lastMessage: latest })
    } catch (error) {
      log('warn', `recent top message hydration failed conversation=${conversation.id} message=${target.id}`, error)
      return conversation
    }
  }

  async getRawMessageRecord(conversation: QQConversation, id: string): Promise<MsgRecord | null> {
    const service = this.requireMsgService()
    const response = await retryTransientInvalidArgument(
      () => service.getMsgsByMsgId(contact(conversation), [id]),
    )
    if (response.result !== 0) throw new Error(`getMsgsByMsgId: ${response.errMsg} (${response.result})`)
    return response.msgList[0] ?? null
  }

  async transcribeVoice(locator: QQMediaLocator): Promise<string> {
    if (locator.kind !== 'voice') throw new Error('media is not a voice message')
    const conversation = this.getConversation(conversationId(locator.chatType, locator.peerUid))
    const service = this.requireMsgService()
    if (!service.translatePtt2Text) throw new Error('native QQ voice transcription is unavailable')
    const findVoice = (record: MsgRecord | null | undefined) => record?.elements.find((element) =>
      element.elementId === locator.elementId && Boolean(element.pttElement))
    let record = await this.getRawMessageRecord(conversation, locator.messageId)
    let voice = findVoice(record)
    if (!voice) throw new Error('voice message element was not found')
    const existing = voice.pttElement?.text?.trim()
    if (existing) return existing

    const result = await service.translatePtt2Text(locator.messageId, contact(conversation), {
      elementType: 4,
      elementId: locator.elementId,
      pttElement: voice.pttElement,
    })
    if (result.result !== 0) {
      throw new Error(`translatePtt2Text: ${result.errMsg} (${result.result})`)
    }
    for (let attempt = 0; attempt < 40; attempt++) {
      await delay(250)
      record = await this.getRawMessageRecord(conversation, locator.messageId)
      voice = findVoice(record)
      const transcript = voice?.pttElement?.text?.trim()
      if (transcript) return transcript
      if (voice?.pttElement?.translateStatus !== undefined && voice.pttElement.translateStatus < 0) {
        throw new Error(`native QQ voice transcription failed (${voice.pttElement.translateStatus})`)
      }
    }
    throw new Error('native QQ voice transcription timed out')
  }

  async getRawMessagesAroundSeq(conversation: QQConversation, seq: string, count = 20): Promise<{
    before: { result: number, errMsg: string, count: number }
    after: { result: number, errMsg: string, count: number }
    messages: MsgRecord[]
  }> {
    const service = this.requireMsgService()
    if (!service.getMsgsBySeqAndCount) throw new Error('getMsgsBySeqAndCount is unavailable in this QQNT build')
    const peer = contact(conversation)
    const selectedCount = clamp(count, 1, 200)
    const [before, after] = await Promise.all([
      retryHistoryCall(() => service.getMsgsBySeqAndCount!(peer, seq, selectedCount, true, true)),
      retryHistoryCall(() => service.getMsgsBySeqAndCount!(peer, seq, selectedCount, false, true)),
    ])
    const records = new Map<string, MsgRecord>()
    for (const record of [...before.msgList, ...after.msgList]) records.set(record.msgId, record)
    return {
      before: { result: before.result, errMsg: before.errMsg, count: before.msgList.length },
      after: { result: after.result, errMsg: after.errMsg, count: after.msgList.length },
      messages: [...records.values()].sort((left, right) => {
        const seqOrder = BigInt(left.msgSeq || '0') - BigInt(right.msgSeq || '0')
        if (seqOrder) return seqOrder < 0n ? -1 : 1
        return Number(left.msgTime) - Number(right.msgTime)
      }),
    }
  }

  async getMultiForwardMessages(locator: QQMultiForwardLocator): Promise<QQMessage[]> {
    const service = this.requireMsgService()
    if (!service.getMultiMsg) throw new Error('getMultiMsg is unavailable in this QQNT build')
    const conversation = this.getConversation(locator.conversationId)
    const parentMessageId = locator.parentMessageId ?? locator.rootMessageId
    log('info', `native API start name=getMultiMsg conversation=${conversation.id} root=${locator.rootMessageId} parent=${parentMessageId}`)
    let response = await retryTransientInvalidArgument(() => service.getMultiMsg!(
      contact(conversation), locator.rootMessageId, parentMessageId,
    ))
    log('info', `native API complete name=getMultiMsg conversation=${conversation.id} root=${locator.rootMessageId} parent=${parentMessageId} result=${response.result} err=${JSON.stringify(response.errMsg)} messages=${response.msgList.length}`)
    // 部分被再次转发的嵌套合并转发会将资源挂在嵌套消息自身而非最外层 rootMsgId 下，查找失败时回退为 `(parent, parent)`。
    if (response.result !== 0 && parentMessageId !== locator.rootMessageId) {
      log('info', `native API retry name=getMultiMsg conversation=${conversation.id} root=${parentMessageId} parent=${parentMessageId} reason=nested-resource-fallback`)
      const fallback = await retryTransientInvalidArgument(() => service.getMultiMsg!(
        contact(conversation), parentMessageId, parentMessageId,
      ))
      log('info', `native API complete name=getMultiMsg conversation=${conversation.id} root=${parentMessageId} parent=${parentMessageId} result=${fallback.result} err=${JSON.stringify(fallback.errMsg)} messages=${fallback.msgList.length} fallback=true`)
      if (fallback.result === 0) response = fallback
    }
    if (response.result !== 0) throw new Error(`getMultiMsg: ${response.errMsg} (${response.result})`)
    const records = response.msgList.filter((record) => !isRecalledRecord(record))
    const participants = resolveMultiForwardParticipants(locator, records)
    log('info', `native API merged-forward avatars conversation=${conversation.id} root=${locator.rootMessageId} records=${records.length} archivedAvatars=${records.filter((record) => record.multiTransInfo?.fromFaceUrl?.trim()).length}`)
    return Promise.all(records.map(async (record) => {
      const participant = participants.get(record)!
      return this.mapMessagePrepared(record, {
        multiForwardRootId: locator.rootMessageId,
        multiForwardConversationId: locator.conversationId,
        // 延迟语音转码，避免打开含大量语音的合并转发时阻塞首屏返回。
        deferVoicePreparation: true,
        sender: {
          id: participant.id,
          name: participant.name,
          alias: participant.alias,
          avatar: participant.avatarUrl
            ? directAvatarMedia(participant.id, participant.avatarUrl, participant.avatarUin)
            : participant.avatarUin
              ? qlogoAvatarMedia(participant.id, participant.avatarUin)
              : undefined,
        },
        outgoing: false,
      })
    }))
  }

  private async getMessageRecord(
    conversation: QQConversation,
    id: string,
    sequence?: string,
  ): Promise<MsgRecord | null> {
    const service = this.requireMsgService()
    const peer = contact(conversation)
    log('info', `native API start name=getMsgsByMsgId conversation=${conversation.id} message=${id}`)
    const response = await retryTransientInvalidArgument(() => service.getMsgsByMsgId(peer, [id]))
    log('info', `native API complete name=getMsgsByMsgId conversation=${conversation.id} message=${id} result=${response.result} err=${JSON.stringify(response.errMsg)} records=${response.msgList.length}`)
    if (response.result !== 0) throw new Error(`getMsgsByMsgId: ${response.errMsg} (${response.result})`)
    const record = response.msgList.find((item) => item.msgId === id)
    if (record && !isRecalledRecord(record)) return record

    // 旧消息可能已从 msgId 索引淘汰，群聊下回退使用单调递增的 msgSeq 查询。
    if (conversation.chatType !== CHAT_GROUP || !sequence || !service.getMsgsBySeqAndCount) return null
    log('info', `native API start name=getMsgsBySeqAndCount(message) conversation=${conversation.id} sequence=${sequence}`)
    const bySequence = await retryHistoryCall(
      () => service.getMsgsBySeqAndCount!(peer, sequence, 1, true, true),
    )
    log('info', `native API complete name=getMsgsBySeqAndCount(message) conversation=${conversation.id} sequence=${sequence} result=${bySequence.result} err=${JSON.stringify(bySequence.errMsg)} records=${bySequence.msgList.length}`)
    if (bySequence.result !== 0 && !bySequence.msgList.length) {
      throw new Error(`getMsgsBySeqAndCount: ${bySequence.errMsg} (${bySequence.result})`)
    }
    const sequenceRecord = bySequence.msgList.find((item) => item.msgSeq === sequence)
    return sequenceRecord && !isRecalledRecord(sequenceRecord) ? sequenceRecord : null
  }

  async getStickerPacks(cursor?: string, limit = 100): Promise<{
    packs: QQStickerPackSummary[]
    nextCursor?: string
  }> {
    const [favoritePack] = await Promise.all([
      this.loadFavoriteStickerPack(),
      this.loadStickerPackCatalog(),
    ])
    const offset = parseCursor(cursor)
    const packsById = new Map<string, QQStickerPackSummary>()
    for (const item of this.stickerPackInfo.values()) {
      const packId = String(item.epId)
      const loaded = this.stickerPacks.get(packId)
      packsById.set(packId, {
        packId, title: loaded?.title || item.tabName || packId,
        version: loaded?.version ?? 1,
        count: loaded?.count ?? loaded?.stickers.length,
      })
    }
    // 无头模式下底部表情栏快照可能为空，需合并进程内已直接加载过的商城表情包。
    for (const loaded of this.stickerPacks.values()) {
      if (loaded.packId === FAVORITE_STICKER_PACK_ID) continue
      packsById.set(loaded.packId, {
        packId: loaded.packId, title: loaded.title,
        version: loaded.version ?? 1,
        count: loaded.count ?? loaded.stickers.length,
      })
    }
    const packs = [...packsById.values()]
    packs.unshift({
      packId: favoritePack.packId,
      title: favoritePack.title,
      count: favoritePack.count,
      version: favoritePack.version ?? 1,
    })
    const selected = packs.slice(offset, offset + clamp(limit, 1, 200))
    return {
      packs: selected,
      nextCursor: offset + selected.length < packs.length ? String(offset + selected.length) : undefined,
    }
  }

  async getStickerPack(packId: string): Promise<QQStickerPack | null> {
    if (packId === FAVORITE_STICKER_PACK_ID) return this.loadFavoriteStickerPack()
    const cached = this.stickerPacks.get(packId)
    if (cached) return cached
    await this.loadStickerPackCatalog()
    const info = this.stickerPackInfo.get(packId)
    const service = this.requireMsgService()
    if (!service.getMarketEmoticonPath) return null
    const epId = info?.epId ?? Number(packId)
    if (!Number.isSafeInteger(epId) || epId <= 0) return null
    const downloaded = service.fetchMarketEmotionJsonFile
      ? await service.fetchMarketEmotionJsonFile(epId)
      : info && service.fetchMarketEmoticonShowImage
        ? await service.fetchMarketEmoticonShowImage({
            epId,
            wordingId: String(info.wordingId),
            type: info.tabType,
            name: info.tabName,
            valid: true,
          })
        : null
    if (!downloaded) return null
    if (downloaded.result !== 0) {
      throw new Error(`fetchMarketEmotionJsonFile: ${downloaded.errMsg} (${downloaded.result})`)
    }
    const jsonPath = (await this.getMarketEmoticonPaths(epId, [], 1)).get(packId)?.path
    if (!jsonPath || !existsSync(jsonPath)) throw new Error(`QQ sticker pack ${packId} has no detail JSON`)
    const detail = JSON.parse(await readFile(jsonPath, 'utf8')) as {
      name?: string
      isApng?: number
      imgs?: Array<{
        id?: string
        name?: string
        wWidthInPhone?: number
        wHeightInPhone?: number
        isApng?: number | boolean
      }>
    }
    const rows = (detail.imgs ?? []).filter((item): item is {
      id: string
      name?: string
      wWidthInPhone?: number
      wHeightInPhone?: number
      isApng?: number | boolean
    } => Boolean(item.id))
    const ids = rows.map((item) => item.id)
    const [staticPaths, dynamicPaths, keys] = await Promise.all([
      this.getMarketEmoticonPaths(epId, ids, 3),
      this.getMarketEmoticonPaths(epId, ids, 5),
      service.getMarketEmoticonEncryptKeys?.(epId, ids),
    ])
    const keyMap = keys?.result === 0 ? keys.encryptKeyMap : new Map<string, string>()
    const stickers = await mapConcurrent(rows, 4, async (item): Promise<QQSticker> => {
      const staticPath = staticPaths.get(item.id)?.path || undefined
      const dynamicPath = dynamicPaths.get(item.id)?.path || undefined
      const animated = detail.isApng === 1 || Boolean(item.isApng) || info?.tabType === 3 || Boolean(dynamicPath)
      const reference: QQStickerReference = {
        kind: 'market', packageId: packId, stickerId: item.id,
        name: item.name || info?.tabName || '[表情]', key: keyMap.get(item.id) ?? '',
        width: positiveInteger(item.wWidthInPhone, 240),
        height: positiveInteger(item.wHeightInPhone, 240),
        animated,
        staticPath,
        staticSize: staticPath && existsSync(staticPath) ? statSync(staticPath).size : undefined,
        dynamicPath,
      }
      reference.mimeType = await this.resolveMarketStickerMimeType(
        reference,
        detail.isApng === 1 || Boolean(item.isApng),
      )
      const sticker: QQSticker = {
        stickerId: marketStickerId(packId, item.id),
        packId,
        title: item.name || info?.tabName || detail.name || packId,
        format: animated ? 'animated' : 'static',
        mimeType: reference.mimeType,
        width: reference.width,
        height: reference.height,
        size: [dynamicPath, staticPath]
          .map((path) => path && existsSync(path) ? statSync(path).size : undefined)
          .find((size): size is number => size !== undefined),
        version: 1,
        reference,
      }
      this.rememberSticker(sticker)
      return sticker
    })
    const pack: QQStickerPack = {
      packId, title: info?.tabName || detail.name || packId, version: 1, count: stickers.length, stickers,
    }
    this.stickerPacks.set(packId, pack)
    return pack
  }

  async getSticker(stickerId: string): Promise<QQSticker | null> {
    const cached = this.stickers.get(stickerId)
    if (cached) return cached
    const market = parseMarketStickerId(stickerId)
    if (market) {
      return ( (await this.getStickerPack(market.packageId))?.stickers.find(
          (item) => item.stickerId === stickerId,
        ) ?? null
      )
    }
    const favorite = parseFavoriteStickerId(stickerId)
    if (favorite) {
      // 收藏表情同时存在内容（md5）形态与历史 `resId` 形态的 id，冷缓存下也要解析到同一条收藏，
      // 否则客户端缓存的旧 document id 会在 bridge 重启后变成「发不出去」。
      const wanted = favorite.toLowerCase()
      let cursor: string | undefined
      do {
        const page = await this.getSavedStickers(cursor, 200)
        const found = page.stickers.find((item) => matchesFavoriteStickerId(item, wanted))
        if (found) return found
        cursor = page.nextCursor
      } while (cursor)
    }
    return null
  }

  private rememberSticker(sticker: QQSticker): void {
    this.stickers.set(sticker.stickerId, sticker)
    if (sticker.reference.kind !== 'favorite') return
    const { resId, md5 } = sticker.reference
    // 旧投影曾用 `resId` 形态下发收藏表情 id，保留别名让历史 document id 仍可解析。
    if (resId) this.stickers.set(`favorite:${resId}`, sticker)
    const content = favoriteContentKey(resId, md5)
    if (!content) return
    this.stickers.set(`favorite:${content}`, sticker)
    this.stickers.set(`favorite:${content.toUpperCase()}`, sticker)
  }

  async getSavedStickers(cursor?: string, limit = 200): Promise<{
    stickers: QQSticker[]
    nextCursor?: string
  }> {
    const service = this.requireMsgService()
    if (!service.fetchFavEmojiList) return { stickers: [] }
    // 首页强制 forceRefresh，避免在客户端完成初始加载后才挂载时读到空快照；后续分页不刷新以免重置游标。
    const result = await service.fetchFavEmojiList(
      cursor ?? '', clamp(limit, 1, 200), true, cursor === undefined || cursor === '',
    )
    if (result.result !== 0) throw new Error(`fetchFavEmojiList: ${result.errMsg} (${result.result})`)
    const stickers = await mapConcurrent(result.emojiInfoList, 8, async (item) => ({
      ...await this.mapFavoriteSticker(item),
      packId: FAVORITE_STICKER_PACK_ID,
    }))
    for (const sticker of stickers) this.rememberSticker(sticker)
    if (!cursor) this.lastFavoriteDigest = favoriteListDigest(result.emojiInfoList)
    return {
      stickers,
      nextCursor: stickers.length >= clamp(limit, 1, 200)
        ? result.emojiInfoList.at(-1)?.resId || undefined
        : undefined,
    }
  }

  async openSticker(
    reference: QQStickerReference,
    options: { cacheDigest?: boolean, bypassFileCache?: boolean } = {},
  ): Promise<{
    stream: Readable
    mimeType: string
    size?: number
  }> {
    if (reference.kind === 'sysface') {
      const resolved = reference.url
        ? undefined
        : await this.packetClientForSession().getSysFace(reference.faceId).catch(() => undefined)
      if (resolved) {
        if (resolved.url) reference.url = resolved.url
        reference.name ||= resolved.name
        reference.packId ??= String(resolved.aniStickerPackId)
        reference.stickerId ??= String(resolved.aniStickerId)
        reference.stickerType ??= resolved.aniStickerType
        reference.width ??= positiveInteger(resolved.width, 240)
        reference.height ??= positiveInteger(resolved.height, 240)
      }
      const entry = await this.resolveFaceAssetEntry(reference.faceId, {
        animated: reference.animated === true,
        url: reference.url,
      })
      if (!entry) throw new Error(`QQ system face resource is unavailable: ${reference.faceId}`)
      reference.width ??= entry.width
      reference.height ??= entry.height
      return {
        stream: entry.kind === 'path'
          ? fileStream(entry.path, false)
          : Readable.from(entry.bytes),
        mimeType: entry.mimeType,
        size: entry.size,
      }
    }
    if (reference.kind === 'favorite') {
      if (reference.path && existsSync(reference.path)) {
        const mimeType = this.resolveFavoriteStickerMimeType(reference)
        return {
          stream: fileStream(reference.path, false),
          mimeType,
          size: statSync(reference.path).size,
        }
      }
      const cachedPath = options.bypassFileCache ? undefined : this.findCachedFavoriteStickerFile(reference)
      if (cachedPath) {
        const mimeType = this.resolveFavoriteStickerMimeType(reference, cachedPath)
        return {
          stream: fileStream(cachedPath, false),
          mimeType,
          size: statSync(cachedPath).size,
        }
      }
      const cacheKey = favoriteStickerAssetKey(reference)
      const missingUntil = this.missingStickerAssets.get(cacheKey) ?? 0
      if (missingUntil > Date.now()) {
        throw new QQStickerAssetNotFoundError(`QQ favorite sticker asset is temporarily unavailable: ${reference.resId}`)
      }
      this.missingStickerAssets.delete(cacheKey)
      const cacheDigest = options.cacheDigest ?? true
      if (reference.url) {
        const response = await fetch(reference.url)
        if (!response.ok || !response.body) {
          if (response.status === 404 || response.status === 410) {
            this.missingStickerAssets.set(cacheKey, Date.now() + this.stickerMissingCacheTtlMs)
            throw new QQStickerAssetNotFoundError(`QQ favorite sticker download failed: ${response.status}`)
          }
          throw new Error(`QQ favorite sticker download failed: ${response.status}`)
        }
        return this.openFavoriteStickerResponse(reference, response,
          numberOrUndefined(response.headers.get('content-length') ?? undefined) ?? reference.size, cacheDigest)
      }
      if (reference.locator) {
        const direct = await this.getDirectUrl(reference.locator)
        if (!direct) {
          this.missingStickerAssets.set(cacheKey, Date.now() + this.stickerMissingCacheTtlMs)
          throw new QQStickerAssetNotFoundError(`QQ favorite sticker direct URL is unavailable: ${reference.resId}`)
        }
        const response = await fetch(direct.url)
        if (!response.ok || !response.body) {
          if (response.status === 404 || response.status === 410) {
            this.missingStickerAssets.set(cacheKey, Date.now() + this.stickerMissingCacheTtlMs)
            throw new QQStickerAssetNotFoundError(`QQ favorite sticker download failed: ${response.status}`)
          }
          throw new Error(`QQ favorite sticker download failed: ${response.status}`)
        }
        return this.openFavoriteStickerResponse(reference, response, reference.size, cacheDigest)
      }
      this.missingStickerAssets.set(cacheKey, Date.now() + this.stickerMissingCacheTtlMs)
      throw new QQStickerAssetNotFoundError(`QQ favorite sticker file is missing: ${reference.resId}`)
    }
    const resolved = await this.resolveMarketStickerPath(reference)
    reference.mimeType = stickerFileMimeType(resolved.path, resolved.encrypted, resolved.animated)
    if (reference.mimeType === 'image/gif' || reference.mimeType === 'image/apng') {
      this.rememberMarketStickerMime(reference, reference.mimeType)
    }
    return {
      stream: fileStream(resolved.path, resolved.encrypted),
      mimeType: reference.mimeType,
      size: statSync(resolved.path).size,
    }
  }

  async setSavedSticker(
    reference: QQStickerReference, saved: boolean,
  ): Promise<void> {
    if (reference.kind === 'sysface') throw new Error('QQ system faces cannot be added to favorites')
    const service = this.requireMsgService()
    if (!saved) {
      if (!service.deleteFavEmoji) throw new Error('QQ favorite deletion is unavailable')
      const resId = reference.kind === 'favorite'
        ? reference.resId
        : (reference.favoriteResId ??
            (await this.findFavoriteResId(reference)))
      if (!resId) return
      const result = await service.deleteFavEmoji([resId])
      if (result.result !== 0) throw new Error(`deleteFavEmoji: ${result.errMsg} (${result.result})`)
      // 一条收藏有内容（md5）与 `resId` 两个 id 形态，删掉后所有别名都不能再解析到它。
      for (const [key, sticker] of this.stickers) {
        if (sticker.reference.kind === 'favorite' && sticker.reference.resId === resId) {
          this.stickers.delete(key)
        }
      }
      this.invalidateFavoriteStickerPack()
      return
    }
    if (!service.addFavEmoji) throw new Error('QQ favorite creation is unavailable')
    if (reference.kind === 'market' && service.fetchMarketEmoticonAuthDetail) {
      const authorization = await service.fetchMarketEmoticonAuthDetail({
        epId: Number(reference.packageId), eId: reference.stickerId, scene: 0,
      })
      if (authorization.result !== 0) {
        throw new Error(`fetchMarketEmoticonAuthDetail: ${authorization.errMsg} (${authorization.result})`)
      }
    }
    let temporaryDirectory: string | undefined
    try {
      let path: string
      if (reference.kind === 'favorite') {
        path = reference.path
      } else {
        const resolved = await this.resolveMarketStickerPath(reference)
        path = resolved.path
        if (resolved.encrypted) {
          temporaryDirectory = await mkdtemp(join(tmpdir(), 'qqnt-favorite-sticker-'))
          const mimeType = stickerFileMimeType(resolved.path, true, resolved.animated)
          const extension = mimeType === 'image/gif' ? '.gif' : mimeType === 'image/apng' ? '.apng' : '.png'
          path = join(temporaryDirectory, `sticker${extension}`)
          await pipeline(fileStream(resolved.path, true), createWriteStream(path))
        }
      }
      if (!path) throw new Error('QQ sticker has no native file path')
      const result = await service.addFavEmoji(reference.kind === 'market' ? {
        emojiId: reference.stickerId, packageId: Number(reference.packageId), emojiPath: path,
        fileSize: '0', fileName: '', md5: '', isMarkFace: true, isOrigin: false,
      } : {
        emojiId: '', packageId: 0, emojiPath: path,
        fileSize: String(reference.size ?? (existsSync(path) ? statSync(path).size : 0)),
        fileName: reference.name, md5: reference.md5 ?? '', isMarkFace: false, isOrigin: true,
      })
      if (result.result !== 0) throw new Error(`addFavEmoji: ${result.errMsg} (${result.result})`)
    } finally {
      if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true })
    }
    this.invalidateFavoriteStickerPack()
  }

  async prepareMediaUpload(conversationId: string, spec: QQSendMediaSpec): Promise<QQMediaUploadPlan> {
    const conversation = this.getConversation(conversationId)
    if (spec.kind !== 'image' && spec.kind !== 'video' && spec.kind !== 'file') {
      throw new Error('media upload kind must be image, video, or file')
    }
    if (!spec.name) throw new Error('media upload name is required')
    const size = spec.size
    const md5 = spec.md5
    const sha1 = spec.sha1
    if (size === undefined || !md5 || !sha1) throw new Error('media upload preparation requires size, MD5, and SHA-1')
    const packet = this.packetClientForSession()
    const config = this.requireConfig()
    if (spec.kind === 'image') {
      if (spec.picSubType !== undefined
        && (!Number.isSafeInteger(spec.picSubType) || spec.picSubType < 0)) {
        throw new Error('media upload picSubType must be a non-negative integer')
      }
      const picType = spec.picSubType !== undefined
        ? imagePicTypeForMime(normalizeStickerImageMimeType(spec.mimeType), spec.name)
        : imagePicType(spec.name)
      const plan = await packet.prepareImageUpload(conversation.chatType as 1 | 2, conversation.peerUid, {
        name: spec.name, size, md5, sha1, width: spec.width, height: spec.height,
        picType,
        ...(spec.picSubType !== undefined ? { picSubType: spec.picSubType } : {}),
      })
      return {
        prepared: {
          kind: 'image' as const,
          fileUuid: plan.upload.fileUuid,
          msgInfo: plan.upload.msgInfo.toString('base64url'),
          ...(plan.upload.compatQMsg ? { compatQMsg: plan.upload.compatQMsg.toString('base64url') } : {}),
        },
        ...(plan.highway ? { highway: wireHighwayUpload(plan.highway, config.selfUin, size, md5) } : {}),
      }
    }
    if (spec.kind === 'video') {
      const plan = await packet.prepareVideoUpload(conversation.chatType as 1 | 2, conversation.peerUid, {
        name: spec.name, mimeType: spec.mimeType, size, md5, sha1,
        sha1Checkpoints: spec.sha1Checkpoints,
        width: spec.width, height: spec.height, duration: spec.duration,
        thumbnail: spec.thumbnail,
      })
      return {
        prepared: {
          kind: 'video' as const,
          fileUuid: plan.upload.fileUuid,
          msgInfo: plan.upload.msgInfo.toString('base64url'),
        },
        ...(plan.highway ? { highway: wireHighwayUpload(plan.highway, config.selfUin, size, md5) } : {}),
        ...(plan.thumbnailHighway ? { auxiliaryHighways: [{
          role: 'thumbnail' as const,
          ...(!spec.thumbnail ? { bytes: VIDEO_THUMBNAIL_BYTES.toString('base64url') } : {}),
          highway: wireHighwayUpload(
            plan.thumbnailHighway,
            config.selfUin,
            plan.thumbnail.size,
            plan.thumbnail.md5,
          ),
        }] } : {}),
      }
    }
    if (!spec.file10MMd5) throw new Error('file upload preparation requires 10 MiB MD5')
    const plan = await packet.prepareFileUpload(
      conversation.chatType as 1 | 2, conversation.peerUid, config.selfUin, config.selfUid,
      { name: spec.name, size, md5, sha1, file10MMd5: spec.file10MMd5 },
    )
    return {
      prepared: {
        kind: 'file' as const,
        fileUuid: plan.upload.fileUuid,
        fileHash: plan.upload.fileHash,
        exists: plan.upload.exists,
        commandId: plan.upload.commandId,
      },
      ...(plan.highway ? { highway: wireHighwayUpload(plan.highway, config.selfUin, size, md5) } : {}),
    }
  }

  async send(manifest: SendManifest, body: Readable): Promise<QQMessage> {
    const conversation = this.getConversation(manifest.conversationId)
    const content = normalizeSendBody(manifest)
    const text = sendBodyText(content)
    const voice = content.media.find((media) => media.kind === 'voice')
    if (isDeviceChatType(conversation.chatType)) {
      return this.sendDeviceMessage(conversation, manifest, content, body)
    }
    const peerUin = await this.requireProtocolPeerUin(conversation)
    const groupFile = conversation.chatType === CHAT_GROUP
      ? content.media.find((media) => media.kind === 'file')
      : undefined
    if (groupFile && (
      content.media.length !== 1 || text
      || manifest.replyToId || manifest.replyToSequence || manifest.sticker
    )) {
      throw new Error('QQ group file messages must contain exactly one file without a caption or reply')
    }
    const protocolParts: DirectMessagePart[] = []
    if (manifest.replyToId || (!voice && manifest.replyToSequence)) {
      protocolParts.push(await this.directReplyPart(
        conversation, manifest.replyToId, manifest.replyToSequence,
      ))
    }
    // 图文混排消息先按槽位收集，等请求体中的媒体流按顺序读取完毕后再按 `content.order` 组装。
    const textSlots: DirectMessagePart[][] | undefined = content.order
      ? content.textParts.map(() => [])
      : undefined
    const mediaSlots: DirectMessagePart[][] = content.media.map(() => [])
    for (const part of content.textParts) await this.resolveNumericMentions(part)
    if (textSlots) {
      content.textParts.forEach((part, index) => textSlots[index]!.push(...directTextParts(part)))
    } else {
      for (const part of content.textParts) protocolParts.push(...directTextParts(part))
    }
    const cleanup: string[] = []
    const sentMediaPaths: Array<string | undefined> = []
    let voicePtt: { filePath: string, duration: number, md5: string } | undefined
    let expectedSticker: PendingStickerExpectation | undefined
    let firstMediaFileUuid: string | undefined
    let firstMediaMd5: string | undefined
    let preserveUntil: number | undefined
    try {
      if (manifest.sticker && content.media.length) throw new Error('a message cannot contain both sticker and media')
      if (voice && (content.media.length !== 1 || text || manifest.sticker || content.uploadedMedia || manifest.replyToSequence)) {
        throw new Error('voice messages must contain exactly one voice item')
      }
      if (manifest.sticker?.kind === 'sysface') {
        this.rememberSticker(stickerFromReference(manifest.sticker))
        expectedSticker = { kind: 'sysface', faceId: Number(manifest.sticker.faceId) }
        protocolParts.push({ kind: 'face', face: {
          faceId: Number(manifest.sticker.faceId), faceType: manifest.sticker.faceType,
          packId: manifest.sticker.packId, stickerId: manifest.sticker.stickerId,
          sourceType: manifest.sticker.sourceType, stickerType: manifest.sticker.stickerType,
          resultId: manifest.sticker.resultId,
        } })
      } else if (manifest.sticker?.kind === 'market') {
        this.rememberSticker(stickerFromReference(manifest.sticker))
        expectedSticker = {
          kind: 'market',
          packageId: Number(manifest.sticker.packageId),
          emojiId: manifest.sticker.stickerId,
        }
        protocolParts.push({ kind: 'market-face', face: {
          name: manifest.sticker.name, emojiId: manifest.sticker.stickerId,
          packageId: Number(manifest.sticker.packageId), key: manifest.sticker.key,
          width: manifest.sticker.width, height: manifest.sticker.height,
        } })
      } else if (manifest.sticker?.kind === 'favorite') {
        const favoriteStartedAt = Date.now()
        const sticker = manifest.sticker
        const localPath = sticker.path && existsSync(sticker.path) ? sticker.path : undefined
        const cachedFilePath = localPath ? undefined : this.findCachedFavoriteStickerFile(sticker)
        let digest = localPath ? undefined : this.lookupFavoriteStickerDigest(sticker)
        let stickerPath = localPath ?? cachedFilePath
        const digestSource: 'cache' | 'local' | 'remote' = digest ? 'cache' : stickerPath ? 'local' : 'remote'
        let stageMs = 0

        if (!digest) {
          const stageStartedAt = Date.now()
          if (stickerPath) {
            sticker.mimeType = this.resolveFavoriteStickerMimeType(sticker, stickerPath)
            digest = await this.hashFavoriteLocalFile(stickerPath, sticker)
            this.rememberFavoriteStickerDigest(sticker, digest)
          } else {
            const staged = await this.stageRemoteFavoriteSticker(sticker, cleanup, { requireFile: false })
            stickerPath = staged.path
            digest = staged.digest
          }
          stageMs = Date.now() - stageStartedAt
        }

        sticker.size = digest.size
        sticker.md5 ??= digest.md5
        sticker.width ??= digest.width
        sticker.height ??= digest.height
        sticker.mimeType = digest.mimeType ?? this.resolveFavoriteStickerMimeType(sticker, stickerPath)
        sticker.animated = isAnimatedStickerMimeType(sticker.mimeType)
        this.rememberSticker(stickerFromReference(sticker))

        const uploadFavorite = (
          currentDigest: FavoriteStickerDigest,
          currentPath: string | undefined,
        ): Promise<PreparedImageUpload> => {
          const spec: DirectImageSpec = {
            name: sticker.name,
            size: currentDigest.size,
            md5: currentDigest.md5,
            sha1: currentDigest.sha1,
            width: sticker.width,
            height: sticker.height,
            picType: imagePicTypeForMime(sticker.mimeType, sticker.name),
            picSubType: 1,
          }
          // 命中秒传时 `lazyUploadSource` 不会被打开；仅在 QQ 返回 Highway 时才读本地缓存或回源下载。
          return this.packetClientForSession().uploadImage(
            conversation.chatType as 1 | 2,
            conversation.peerUid,
            this.requireConfig().selfUin,
            spec,
            lazyUploadSource(async () => {
              if (currentPath && existsSync(currentPath) && statSync(currentPath).size === currentDigest.size) {
                return createReadStream(currentPath)
              }
              const staged = await this.stageRemoteFavoriteSticker(sticker, cleanup, { requireFile: true })
              if (staged.digest.md5 !== currentDigest.md5
                || staged.digest.sha1 !== currentDigest.sha1
                || staged.digest.size !== currentDigest.size) {
                throw new StaleFavoriteStickerDigestError({ path: staged.path!, digest: staged.digest })
              }
              return createReadStream(staged.path!)
            }),
          )
        }

        const uploadStartedAt = Date.now()
        let uploaded: PreparedImageUpload
        try {
          uploaded = await uploadFavorite(digest, stickerPath)
        } catch (error) {
          if (!(error instanceof StaleFavoriteStickerDigestError)) throw error
          digest = error.staged.digest
          stickerPath = error.staged.path
          sticker.size = digest.size
          sticker.md5 = digest.md5
          sticker.width = digest.width ?? sticker.width
          sticker.height = digest.height ?? sticker.height
          sticker.mimeType = digest.mimeType ?? this.resolveFavoriteStickerMimeType(sticker, stickerPath)
          sticker.animated = isAnimatedStickerMimeType(sticker.mimeType)
          this.rememberSticker(stickerFromReference(sticker))
          uploaded = await uploadFavorite(digest, stickerPath)
        }
        const uploadMs = Date.now() - uploadStartedAt
        log('info', `favorite sticker prepared resId=${sticker.resId} digestSource=${digestSource} fileSource=${localPath ? 'native' : cachedFilePath ? 'cache' : stickerPath ? 'staged' : 'none'} size=${digest.size} stageMs=${stageMs} uploadMs=${uploadMs} totalMs=${Date.now() - favoriteStartedAt}`)
        expectedSticker = {
          kind: 'favorite',
          md5: normalizeNativeHash(digest.md5),
          fileUuid: uploaded.fileUuid || undefined,
        }
        protocolParts.push({ kind: 'image', upload: uploaded })
      }
      if (content.media.length) {
        if (!content.uploadedMedia && content.media.length > 1 && manifest.mediaFraming !== 'length-prefixed-v1') {
          throw new Error('multiple media items require length-prefixed-v1 framing')
        }
        const reader = !content.uploadedMedia && manifest.mediaFraming === 'length-prefixed-v1'
          ? new FramedUploadReader(body)
          : undefined
        if (content.uploadedMedia) body.resume()
        for (const [index, spec] of content.media.entries()) {
          const mediaElement = mediaSlots[index]!
          if (spec.kind === 'voice') {
            const stagingRoot = this.stagingPath('voice')
            mkdirSync(stagingRoot, { recursive: true })
            const inputPath = join(stagingRoot, `${randomUUID()}${safeExtension(spec.name)}`)
            const silkPath = `${inputPath}.silk`
            cleanup.push(inputPath, silkPath)
            try {
              await pipeline(body, byteLimitTransform(this.voiceInputLimitBytes), createWriteStream(inputPath, { flags: 'wx' }))
            } catch (error) {
              await rm(inputPath, { force: true })
              throw error
            }
            const duration = await encodePtt(inputPath, silkPath)
            if (!Number.isFinite(duration) || duration < 0) throw new Error('voice duration is invalid')
            const md5 = await hashFile(silkPath, 'md5')
            voicePtt = { filePath: silkPath, duration, md5 }
            if (index === 0) firstMediaMd5 = normalizeNativeHash(md5)
            sentMediaPaths.push(silkPath)
            continue
          }
          const prepared = content.uploadedMedia?.[index]
          if (prepared) {
            if (prepared.kind !== spec.kind) throw new Error(`uploaded media ${index} kind does not match`)
            const size = spec.size
            const md5 = spec.md5
            const sha1 = spec.sha1
            if (size === undefined || !md5 || !sha1) throw new Error(`uploaded media ${index} metadata is incomplete`)
            if (prepared.kind === 'image') {
              const msgInfo = Buffer.from(prepared.msgInfo, 'base64url')
              if (!prepared.fileUuid || !msgInfo.length) throw new Error(`uploaded image ${index} metadata is incomplete`)
              if (index === 0) {
                firstMediaFileUuid = prepared.fileUuid
                firstMediaMd5 = normalizeNativeHash(md5)
              }
              mediaElement.push({ kind: 'image', upload: {
                fileUuid: prepared.fileUuid, ipv4s: [], msgInfo, msgInfoBodies: [],
                ...(prepared.compatQMsg ? { compatQMsg: Buffer.from(prepared.compatQMsg, 'base64url') } : {}),
              } })
              continue
            }
            if (prepared.kind === 'video') {
              const msgInfo = Buffer.from(prepared.msgInfo, 'base64url')
              if (!prepared.fileUuid || !msgInfo.length) throw new Error(`uploaded video ${index} metadata is incomplete`)
              if (index === 0) {
                firstMediaFileUuid = prepared.fileUuid
                firstMediaMd5 = normalizeNativeHash(md5)
              }
              mediaElement.push({ kind: 'video', upload: {
                fileUuid: prepared.fileUuid,
                thumbnailFileUuid: '',
                msgInfo,
                msgInfoBodies: [],
                videoIpv4s: [],
                thumbnailIpv4s: [],
              } })
              continue
            }
            if (!spec.file10MMd5) throw new Error(`uploaded file ${index} metadata is incomplete`)
            const expectedCommand = conversation.chatType === CHAT_GROUP ? 71 : 95
            if (!prepared.fileUuid || prepared.commandId !== expectedCommand) {
              throw new Error(`uploaded file ${index} protocol metadata is invalid`)
            }
            const uploaded = {
              fileUuid: prepared.fileUuid, fileHash: prepared.fileHash,
              exists: prepared.exists, commandId: prepared.commandId,
            }
            await this.packetClientForSession().completeFileUpload(
              conversation.chatType as 1 | 2, conversation.peerUid, this.requireConfig().selfUid, uploaded,
            )
            if (index === 0) {
              firstMediaFileUuid = uploaded.fileUuid
              firstMediaMd5 = normalizeNativeHash(md5)
            }
            mediaElement.push({
              kind: 'file', upload: uploaded,
              spec: { name: spec.name, size, md5, sha1, file10MMd5: spec.file10MMd5 },
            })
            continue
          }
          const mediaBody = reader ? reader.media(index) : body
          let path: string | undefined
          let size = spec.size
          let md5 = spec.md5
          let sha1 = spec.sha1
          let sha1Checkpoints = spec.kind === 'video' ? spec.sha1Checkpoints : undefined
          let file10MMd5 = spec.file10MMd5
          let dimensions = spec.width && spec.height
            ? { width: spec.width, height: spec.height }
            : undefined
          let uploadBody: AsyncIterable<Uint8Array> = mediaBody
          const requiresStaging = size === undefined || !md5 || !sha1
            || (spec.kind === 'file' && !file10MMd5)
            || (spec.kind === 'video'
              && sha1Checkpoints?.length !== Math.ceil((size ?? 0) / HIGHWAY_BLOCK_SIZE))
          if (requiresStaging) {
            const stagingRoot = this.stagingPath(spec.kind)
            mkdirSync(stagingRoot, { recursive: true })
            path = join(stagingRoot, `${randomUUID()}${safeExtension(spec.name)}`)
            cleanup.push(path)
            await pipeline(mediaBody, createWriteStream(path, { flags: 'wx' }))
            const actualSize = statSync(path).size
            if (size !== undefined && actualSize !== size) {
              throw new Error(`incomplete upload ${index}: expected ${size} bytes, received ${actualSize}`)
            }
            size = actualSize
            const hashes = await Promise.all([
              md5 ? Promise.resolve(md5) : hashFile(path, 'md5'),
              sha1 ? Promise.resolve(sha1) : hashFile(path, 'sha1'),
              spec.kind === 'file' && !file10MMd5 ? hashFilePrefix(path, 'md5', 10 * 1024 * 1024) : Promise.resolve(file10MMd5),
              spec.kind === 'image' && !dimensions ? imageFileDimensions(path) : Promise.resolve(dimensions),
              spec.kind === 'video'
                ? hashHighwaySha1Checkpoints(path, actualSize)
                : Promise.resolve(sha1Checkpoints),
            ])
            ;[md5, sha1, file10MMd5, dimensions, sha1Checkpoints] = hashes
            uploadBody = createReadStream(path)
          }
          if (size === undefined || !md5 || !sha1) throw new Error(`media ${index} metadata is incomplete`)
          if (spec.kind === 'image') {
            const uploaded = await this.packetClientForSession().uploadImage(
              conversation.chatType as 1 | 2,
              conversation.peerUid,
              this.requireConfig().selfUin,
              {
                name: spec.name, size, md5, sha1,
                width: dimensions?.width, height: dimensions?.height, picType: imagePicType(spec.name),
              },
              uploadBody,
            )
            if (index === 0) {
              firstMediaFileUuid = uploaded.fileUuid || undefined
              firstMediaMd5 = normalizeNativeHash(md5)
            }
            sentMediaPaths.push(path)
            mediaElement.push({ kind: 'image', upload: uploaded })
            continue
          }
          if (spec.kind === 'video') {
            const uploaded = await this.packetClientForSession().uploadVideo(
              conversation.chatType as 1 | 2,
              conversation.peerUid,
              this.requireConfig().selfUin,
              {
                name: spec.name, mimeType: spec.mimeType, size, md5, sha1, sha1Checkpoints,
                width: spec.width, height: spec.height, duration: spec.duration,
              },
              uploadBody,
            )
            if (index === 0) {
              firstMediaFileUuid = uploaded.fileUuid || undefined
              firstMediaMd5 = normalizeNativeHash(md5)
            }
            sentMediaPaths.push(path)
            mediaElement.push({ kind: 'video', upload: uploaded })
            continue
          }
          if (!file10MMd5) throw new Error(`file ${index} metadata is incomplete`)
          const config = this.requireConfig()
          const uploaded = await this.packetClientForSession().uploadFile(
            conversation.chatType as 1 | 2,
            conversation.peerUid,
            config.selfUin,
            config.selfUid,
            { name: spec.name, size, md5, sha1, file10MMd5 },
            uploadBody,
          )
          if (index === 0) {
            firstMediaFileUuid = uploaded.fileUuid || undefined
            firstMediaMd5 = normalizeNativeHash(md5)
          }
          sentMediaPaths.push(path)
          mediaElement.push({
            kind: 'file', upload: uploaded,
            spec: { name: spec.name, size, md5, sha1, file10MMd5 },
          })
        }
        await reader?.finish()
      } else {
        body.resume()
      }
      if (content.order) {
        for (const element of content.order) {
          protocolParts.push(...(element.type === 'text' ? textSlots![element.index]! : mediaSlots[element.index]!))
        }
      } else {
        for (const slot of mediaSlots) protocolParts.push(...slot)
      }
      if (!protocolParts.length && !voicePtt) throw new Error('message must contain text, media, or sticker')
      const startedAt = Math.floor(Date.now() / 1000)
      const id = '0'
      const pending = deferred<MsgRecord>()
      const accepted = deferred<void>()
      const minimumStatus = content.media.length || manifest.sticker ? 2 : 1
      const groupFilePart = conversation.chatType === CHAT_GROUP
        ? protocolParts.find((part) => part.kind === 'file')
        : undefined
      const expected: PendingSendExpectation = {
        ...buildPendingTextExpectation(content),
        expectedMediaName: content.media[0]?.kind === 'voice' ? undefined : content.media[0]?.name,
        expectedMediaKind: manifest.sticker ? 'sticker' : content.media[0]?.kind,
        // 群文件重名时 QQ 会把落地的名字改成 `名字.1`，回包再按名字就永远对不上；
        // 用上传得到的文件 UUID / MD5 / 表情身份指认本次发送。
        expectedFileUuid: groupFilePart?.upload.fileUuid ?? firstMediaFileUuid,
        expectedMediaMd5: firstMediaMd5,
        expectedSticker,
      }
      const sequenceReady = !voicePtt && !groupFilePart ? deferred<void>() : undefined
      const pendingEntry: typeof this.pendingUnassigned[number] = {
        conversationId: conversationId(conversation.chatType, conversation.peerUid),
        pending,
        accepted,
        sequenceReady,
        minimumStatus,
        startedAt,
        ...expected,
        originRequestId: manifest.originRequestId,
      }
      const protocolName = voicePtt
        ? 'KernelMsgService.sendMsg'
        : groupFilePart
          ? 'OidbSvcTrpcTcp.0x6d9_4'
          : 'MessageSvc.PbSendMsg'
      const pollController = new AbortController()
      this.pendingUnassigned.push(pendingEntry)
      let record: MsgRecord
      try {
        const sendRequest = voicePtt
          ? this.sendNativeVoice(conversation, voicePtt, manifest.replyToId, manifest.replyToSequence)
          : groupFilePart
            ? this.packetClientForSession().publishGroupFile(peerUin, groupFilePart.upload.fileUuid)
          : this.packetClientForSession().sendDirectMessage(
            conversation.chatType as 1 | 2,
            conversation.peerUid,
            peerUin,
            protocolParts,
            this.requireConfig().selfUid,
          )
        log('info', `protocol API start name=${protocolName} conversation=${conversation.id} parts=${protocolParts.length} minimumStatus=${minimumStatus}`)
        const sendResponse = await Promise.race([
          sendRequest,
          pending.promise.then(() => undefined),
        ])
        if (!sendResponse) {
          log('info', `protocol API callback arrived before response name=${protocolName} conversation=${conversation.id}`)
        }
        log('info', `protocol API accepted name=${protocolName} conversation=${conversation.id} message=${id}`)
        const expectedSequence = !voicePtt && sendResponse && 'sequence' in sendResponse
          ? String(conversation.chatType === CHAT_C2C
              ? sendResponse.clientSequence || sendResponse.sequence
              : sendResponse.sequence || sendResponse.clientSequence)
          : undefined
        if (expectedSequence && expectedSequence !== '0') {
          pendingEntry.expectedSequence = expectedSequence
        }
        sequenceReady?.resolve()
        const confirmationPoll = this.pollSentMessage(
          conversation,
          expected,
          startedAt,
          minimumStatus,
          pollController.signal,
          expectedSequence,
          pendingEntry,
        ).then((found) => {
          this.rememberClaimedSendMessage(found.msgId)
          this.rememberMessageOrigin(found.msgId, manifest.originRequestId)
          return found
        })
        record = await withTimeout(Promise.race([
          pending.promise,
          confirmationPoll,
        ]), this.sendTimeoutMs, `QQ did not confirm message ${id}`)
        this.rememberClaimedSendMessage(record.msgId)
        this.rememberMessageOrigin(record.msgId, manifest.originRequestId)
      } finally {
        sequenceReady?.resolve()
        pollController.abort()
        this.pendingMessages.delete(id)
        this.pendingAcceptances.delete(id)
        this.pendingMinimumStatuses.delete(id)
        removePending(this.pendingUnassigned, pending)
      }
      const message = await this.mapMessagePrepared(record)
      log('info', `protocol API confirmed name=${protocolName} conversation=${conversation.id} requestedMessage=${id} confirmedMessage=${message.id} status=${record.sendStatus}`)
      if (content.media.length) {
        const mediaParts = message.parts.filter((part) => part.type === 'media')
        for (const [index, media] of mediaParts.entries()) {
          const spec = content.media[index]
          if (!spec || media.type !== 'media' || spec.kind === 'voice') continue
          // 群文件重名落库时 QQ 把名字改成了 `名字.1`；发送方看到的应当还是自己选的名字。
          if (spec.kind === 'file' && spec.name) {
            media.media.name = spec.name
            media.media.locator.fileName = spec.name
          }
          const path = sentMediaPaths[index]
          if (!path) continue
          media.media.locator.filePath = path
          media.media.size ??= spec.size
          media.media.width ??= spec.width
          media.media.height ??= spec.height
          media.media.duration ??= spec.duration
          media.media.mimeType ??= spec.mimeType
        }
        if (sentMediaPaths.length) preserveUntil = Date.now() + 10 * 60_000
      }
      return message
    } finally {
      if (preserveUntil) {
        const delay = Math.max(0, preserveUntil - Date.now())
        for (const path of cleanup) {
          const timer = setTimeout(() => void rm(path, { force: true }).catch(() => undefined), delay)
          timer.unref()
        }
      } else {
        await Promise.all(cleanup.map((path) => rm(path, { force: true }).catch(() => undefined)))
      }
    }
  }

  private async sendDeviceMessage(
    conversation: QQConversation,
    manifest: SendManifest,
    content: SendBody,
    body: Readable,
  ): Promise<QQMessage> {
    if (content.uploadedMedia?.length) {
      throw new Error('QQ device conversations require streaming media uploads')
    }
    const cleanup: string[] = []
    let preserveUntil: number | undefined
    try {
      const elements: MsgElement[] = []
      if (manifest.replyToId || manifest.replyToSequence) {
        const reply = await this.directReplyPart(conversation, manifest.replyToId, manifest.replyToSequence)
        if (reply.kind !== 'reply') throw new Error('QQ device reply mapping failed')
        elements.push({
          elementType: ELEMENT_REPLY,
          elementId: '',
          replyElement: {
            replayMsgId: reply.reply.messageId,
            replayMsgSeq: reply.reply.sequence,
            replyMsgClientSeq: reply.reply.clientSequence,
            replyMsgTime: reply.reply.time ? String(reply.reply.time) : undefined,
            sourceMsgTextElems: [],
            replyMsgRevokeType: 0,
            sourceMsgIsIncPic: false,
            sourceMsgExpired: false,
          },
        })
      }
      const textSlots: MsgElement[][] | undefined = content.order
        ? content.textParts.map(() => [])
        : undefined
      const mediaSlots: MsgElement[][] = content.media.map(() => [])
      content.textParts.forEach((part, index) => {
        const element: MsgElement = {
          elementType: ELEMENT_TEXT,
          elementId: '',
          textElement: { content: part.text, atType: 0, atUid: '', atTinyId: '', atNtUid: '' },
        }
        if (textSlots) textSlots[index]!.push(element)
        else elements.push(element)
      })
      if (manifest.sticker?.kind === 'sysface') {
        elements.push({
          elementType: ELEMENT_FACE,
          elementId: '',
          faceElement: {
            faceIndex: Number(manifest.sticker.faceId),
            faceType: manifest.sticker.faceType,
            faceText: manifest.sticker.name,
            packId: manifest.sticker.packId,
            stickerId: manifest.sticker.stickerId,
            sourceType: manifest.sticker.sourceType,
            stickerType: manifest.sticker.stickerType,
            resultId: manifest.sticker.resultId,
          },
        })
      } else if (manifest.sticker?.kind === 'market') {
        elements.push({
          elementType: ELEMENT_MARKET_FACE,
          elementId: '',
          marketFaceElement: {
            itemType: 6,
            faceInfo: 1,
            emojiPackageId: Number(manifest.sticker.packageId),
            subType: 3,
            mediaType: 0,
            imageWidth: manifest.sticker.width,
            imageHeight: manifest.sticker.height,
            faceName: manifest.sticker.name,
            emojiId: manifest.sticker.stickerId,
            key: manifest.sticker.key,
          },
        })
      } else if (manifest.sticker?.kind === 'favorite') {
        let sourcePath = manifest.sticker.path && existsSync(manifest.sticker.path)
          ? manifest.sticker.path
          : undefined
        if (!sourcePath) {
          const asset = await this.openSticker(manifest.sticker)
          sourcePath = await this.stageDeviceMedia(
            manifest.sticker.name, asset.stream, 'image', cleanup,
          )
        }
        elements.push(await this.deviceImageElement(sourcePath, manifest.sticker.name))
      }

      const reader = content.media.length > 1
        ? manifest.mediaFraming === 'length-prefixed-v1'
          ? new FramedUploadReader(body)
          : undefined
        : undefined
      if (content.media.length > 1 && !reader) throw new Error('multiple media items require length-prefixed-v1 framing')
      for (const [index, spec] of content.media.entries()) {
        const mediaElement = mediaSlots[index]!
        const source = reader ? reader.media(index) : body
        if (spec.kind === 'voice') {
          const input = await this.stageDeviceMedia(spec.name, source, 'voice', cleanup)
          const silk = `${input}.silk`
          cleanup.push(silk)
          const duration = await encodePtt(input, silk)
          if (!Number.isFinite(duration) || duration < 0) throw new Error('voice duration is invalid')
          mediaElement.push(await this.nativePttElement(silk, duration))
          continue
        }
        const path = await this.stageDeviceMedia(spec.name, source, spec.kind === 'image' ? 'image' : 'file', cleanup)
        mediaElement.push(spec.kind === 'image'
          ? await this.deviceImageElement(path, spec.name, spec.width, spec.height)
          : this.deviceFileElement(path, spec.name))
      }
      await reader?.finish()
      if (!content.media.length) body.resume()
      if (textSlots) {
        for (const element of content.order!) {
          elements.push(...(element.type === 'text' ? textSlots[element.index]! : mediaSlots[element.index]!))
        }
      } else {
        for (const slot of mediaSlots) elements.push(...slot)
      }
      if (!elements.length) throw new Error('message must contain text, media, or sticker')

      const message = await this.sendNativeMessage(
        conversation, elements, manifest, content, sendBodyText(content),
      )
      if (content.media.length || manifest.sticker?.kind === 'favorite') preserveUntil = Date.now() + 10 * 60_000
      return message
    } finally {
      if (preserveUntil) {
        const delay = Math.max(0, preserveUntil - Date.now())
        for (const path of cleanup) {
          const timer = setTimeout(() => void rm(path, { force: true }).catch(() => undefined), delay)
          timer.unref()
        }
      } else {
        await Promise.all(cleanup.map((path) => rm(path, { force: true }).catch(() => undefined)))
      }
    }
  }

  private async stageDeviceMedia(
    name: string,
    source: AsyncIterable<Uint8Array>,
    kind: 'image' | 'file' | 'voice',
    cleanup: string[],
  ): Promise<string> {
    const root = this.stagingPath(kind)
    mkdirSync(root, { recursive: true })
    const path = join(root, `${randomUUID()}${safeExtension(name)}`)
    cleanup.push(path)
    await pipeline(source, createWriteStream(path, { flags: 'wx' }))
    if (!statSync(path).size) throw new Error(`incomplete upload: ${name}`)
    return path
  }

  private async deviceImageElement(
    path: string,
    name: string,
    width?: number,
    height?: number,
  ): Promise<MsgElement> {
    const dimensions = width && height ? { width, height } : await imageFileDimensions(path)
    return {
      elementType: ELEMENT_IMAGE,
      elementId: '',
      picElement: {
        md5HexStr: await hashFile(path, 'md5'),
        fileSize: String(statSync(path).size),
        picWidth: dimensions?.width ?? 0,
        picHeight: dimensions?.height ?? 0,
        fileName: name,
        sourcePath: path,
        original: true,
        picType: imagePicType(name),
        picSubType: 0,
        fileUuid: '',
        fileSubId: '',
        thumbFileSize: 0,
      },
    }
  }

  private deviceFileElement(path: string, name: string): MsgElement {
    return {
      elementType: ELEMENT_FILE,
      elementId: '',
      fileElement: {
        fileName: name,
        filePath: path,
        fileSize: String(statSync(path).size),
        fileMd5: '',
        file10MMd5: '',
        fileSha: '',
        fileSha3: '',
        fileUuid: '',
        fileSubId: '',
      },
    }
  }

  private async nativePttElement(path: string, duration: number): Promise<MsgElement> {
    return {
      elementType: 4,
      elementId: '',
      pttElement: {
        fileName: basename(path),
        filePath: path,
        md5HexStr: await hashFile(path, 'md5'),
        fileSize: String(statSync(path).size),
        duration,
        formatType: 1,
        voiceType: 1,
        voiceChangeType: 0,
        canConvert2Text: true,
        waveAmplitudes: QQ_VOICE_WAVE_AMPLITUDES,
        fileSubId: '',
        playState: 1,
        autoConvertText: 1,
        storeID: 0,
        otherBusinessInfo: { aiVoiceType: 0 },
      },
    }
  }

  private async sendNativeMessage(
    conversation: QQConversation,
    elements: MsgElement[],
    manifest: SendManifest,
    content: SendBody,
    text: string | undefined,
  ): Promise<QQMessage> {
    const service = this.requireMsgService()
    if (typeof service.sendMsg !== 'function') throw new Error('native QQ device sending is unavailable')
    const serverTime = String(Math.floor(Date.now() / 1_000))
    const generatedMessageId = typeof service.generateMsgUniqueId === 'function'
      ? service.generateMsgUniqueId(conversation.chatType, serverTime)
      : service.getMsgUniqueId?.(serverTime)
    if (!generatedMessageId || generatedMessageId === '0') {
      throw new Error('native QQ device sending could not generate a message ID')
    }
    const startedAt = Math.floor(Date.now() / 1_000)
    const pending = deferred<MsgRecord>()
    const accepted = deferred<void>()
    const minimumStatus = content.media.length || manifest.sticker ? 2 : 1
    const expected: PendingSendExpectation = {
      expectedText: text !== undefined ? normalizeLineBreaks(text) : undefined,
      expectedMediaName: content.media[0]?.kind === 'voice' ? undefined : content.media[0]?.name,
      expectedMediaKind: manifest.sticker ? 'sticker' : content.media[0]?.kind,
    }
    const pendingEntry: typeof this.pendingUnassigned[number] = {
      conversationId: conversationId(conversation.chatType, conversation.peerUid),
      pending,
      accepted,
      minimumStatus,
      startedAt,
      ...expected,
      originRequestId: manifest.originRequestId,
    }
    this.pendingUnassigned.push(pendingEntry)
    const pollController = new AbortController()
    try {
      const result = await service.sendMsg(
        '0',
        { chatType: conversation.chatType, peerUid: conversation.peerUid, guildId: generatedMessageId },
        elements,
        new Map<number, unknown>(),
      )
      if (result.result !== 0) throw new Error(`native QQ device send failed (${result.result}): ${result.errMsg}`)
      const record = await withTimeout(Promise.race([
        pending.promise,
        this.pollSentMessage(
          conversation,
          expected,
          startedAt,
          minimumStatus,
          pollController.signal,
          undefined,
          pendingEntry,
        ).then((found) => {
          this.rememberClaimedSendMessage(found.msgId)
          this.rememberMessageOrigin(found.msgId, manifest.originRequestId)
          return found
        }),
      ]), this.sendTimeoutMs, 'QQ did not confirm device message')
      this.rememberClaimedSendMessage(record.msgId)
      this.rememberMessageOrigin(record.msgId, manifest.originRequestId)
      return this.mapMessagePrepared(record)
    } finally {
      pollController.abort()
      removePending(this.pendingUnassigned, pending)
    }
  }

  private async sendNativeVoice(
    conversation: QQConversation,
    ptt: { filePath: string, duration: number, md5?: string },
    replyToId?: string,
    replyToSequence?: string,
  ): Promise<void> {
    const service = this.requireMsgService()
    const sendMsg = (service as { sendMsg?: unknown }).sendMsg
    if (typeof sendMsg !== 'function') throw new Error('native QQ voice sending is unavailable (KernelMsgService.sendMsg)')
    const fileName = basename(ptt.filePath)
    const fileSize = statSync(ptt.filePath).size
    const md5HexStr = ptt.md5 ?? await hashFile(ptt.filePath, 'md5')
    const getRichMediaFilePath = service.getRichMediaFilePathForGuild
    if (typeof getRichMediaFilePath !== 'function') {
      throw new Error('native QQ voice staging is unavailable (KernelMsgService.getRichMediaFilePathForGuild)')
    }
    const filePath = getRichMediaFilePath.call(service, {
      md5HexStr,
      fileName,
      elementType: 4,
      elementSubType: 0,
      thumbSize: 0,
      needCreate: true,
      downloadType: 1,
      file_uuid: '',
    })
    if (!filePath || !isAbsolute(filePath)) throw new Error('native QQ voice staging returned an invalid path')
    await copyFile(ptt.filePath, filePath)
    const element: MsgElement = {
      elementType: 4,
      elementId: '',
      pttElement: {
        fileName,
        filePath,
        md5HexStr,
        fileSize: String(fileSize),
        duration: ptt.duration,
        formatType: 1,
        voiceType: 1,
        voiceChangeType: 0,
        canConvert2Text: true,
        waveAmplitudes: [...QQ_VOICE_WAVE_AMPLITUDES],
        fileSubId: '',
        playState: 1,
        autoConvertText: 1,
        storeID: 0,
        otherBusinessInfo: { aiVoiceType: 0 },
      },
    }
    const serverTime = String(Math.floor(Date.now() / 1_000))
    const generatedMessageId = typeof service.generateMsgUniqueId === 'function'
      ? service.generateMsgUniqueId(conversation.chatType, serverTime)
      : service.getMsgUniqueId?.(serverTime)
    if (!generatedMessageId || generatedMessageId === '0') {
      throw new Error('native QQ voice sending could not generate a message ID')
    }
    const elements: MsgElement[] = []
    if (replyToId) {
      const reply = await this.directReplyPart(conversation, replyToId, replyToSequence)
      if (reply.kind !== 'reply') throw new Error('QQ voice reply mapping failed')
      elements.push({
        elementType: ELEMENT_REPLY,
        elementId: '',
        replyElement: {
          replayMsgId: reply.reply.messageId,
          replayMsgSeq: reply.reply.sequence,
          replyMsgClientSeq: reply.reply.clientSequence,
          replyMsgTime: reply.reply.time ? String(reply.reply.time) : undefined,
          sourceMsgTextElems: [],
          replyMsgRevokeType: 0,
          sourceMsgIsIncPic: false,
          sourceMsgExpired: false,
        },
      })
    }
    elements.push(element)
    const result = await sendMsg.call(service, '0', {
      chatType: conversation.chatType, peerUid: conversation.peerUid, guildId: generatedMessageId,
    }, elements, new Map<number, unknown>())
    if (!result || typeof result !== 'object' || result.result !== 0) {
      throw new Error(`native QQ voice send failed (${String(result?.result ?? 'unknown')}): ${result?.errMsg || 'unknown error'}`)
    }
  }

  private async refreshUnreadMarkers(conversations: readonly QQConversation[]): Promise<void> {
    const service = this.requireMsgService()
    if (!service.getABatchOfContactMsgBoxInfo) return
    if (!conversations.length) return
    const state = conversations.map((conversation) =>
      `${conversation.id}:${conversation.unreadCount}:${conversation.lastMessage?.id ?? ''}`).join('|')
    if (state !== this.unreadBatchState) {
      this.unreadBatchState = state
      this.unreadBatchPromise = this.loadUnreadMarkers(service, conversations)
    }
    await this.unreadBatchPromise
  }

  private async loadUnreadMarkers(
    service: ReturnType<KernelSession['getMsgService']>,
    conversations: readonly QQConversation[],
  ): Promise<void> {
    try {
      log('info', `native API start name=getABatchOfContactMsgBoxInfo contacts=${conversations.length}`)
      const response = await withTimeout(
        retryHistoryCall(() => service.getABatchOfContactMsgBoxInfo!(conversations.map(contact))),
        450,
        'QQ batch unread request timed out',
      )
      if (response.result !== 0) throw new Error(`getABatchOfContactMsgBoxInfo: ${response.errMsg} (${response.result})`)
      const infos = new Map(response.contactMsgBoxInfos.map((info) => [
        `${info.contact.chatType}:${info.contact.peerUid}`,
        info,
      ]))
      let found = 0
      for (const conversation of conversations) {
        const info = infos.get(`${conversation.chatType}:${conversation.peerUid}`)
        if (!info) continue
        const previousUnread = this.contacts.get(conversation.id)?.unreadCount ?? conversation.unreadCount ?? 0
        const unreadCount = Number(info.unreadCnt) || 0
        const marker = info.firstUnreadMsgInfo
        const firstUnread = unreadCount > 0 && marker?.msgSeq && marker.msgSeq !== '0'
          ? marker
          : undefined
        const boxMentions = unreadCount > 0 ? extractMsgBoxMentions(info.listOfSpecificEventTypeInfosInMsgBox) : { count: 0 }
        const unreadMentions = boxMentions
          ? (conversation.unreadMentions && boxMentions.count === 0 && unreadCount > 0 ? conversation.unreadMentions : boxMentions)
          : (unreadCount === 0 ? { count: 0 } : conversation.unreadMentions)
        const merged = this.mergeConversation({
          ...conversation,
          unreadCount,
          unreadMentions,
          firstUnread,
          readInboxMaxMessage: unreadCount > 0 ? conversation.readInboxMaxMessage : undefined,
        })
        this.maybeEmitUpstreamRead(merged, previousUnread, unreadCount, undefined, undefined, conversation.unreadMentions, unreadMentions)
        if (firstUnread) found++
      }
      this.unreadBatchState = conversations.map((conversation) => {
        const current = this.contacts.get(conversation.id) ?? conversation
        return `${current.id}:${current.unreadCount}:${current.lastMessage?.id ?? ''}`
      }).join('|')
      log('info', `native API complete name=getABatchOfContactMsgBoxInfo contacts=${conversations.length} markers=${found}`)
    } catch (error) {
      this.unreadBatchState = ''
      this.unreadBatchPromise = undefined
      log('warn', 'QQ batch unread lookup failed', error)
    }
  }

  private async unreadHistory(
    service: ReturnType<KernelSession['getMsgService']>,
    conversation: QQConversation,
    unreadSeq: string,
    limit: number,
  ): Promise<{ result: number, errMsg: string, msgList: MsgRecord[] }> {
    const peer = contact(conversation)
    const count = Math.max(2, Math.ceil(limit / 2) + 1)
    const call = async (queryOrder: boolean) => {
      const started = Date.now()
      try {
        const result = await retryHistoryCall(
          () => service.getMsgsBySeqAndCount!(peer, unreadSeq, count, queryOrder, false),
        )
        log('info', `native API complete name=getMsgsBySeqAndCount(unread) conversation=${conversation.id} direction=${queryOrder ? 'before' : 'after'} durationMs=${Date.now() - started} result=${result.result} messages=${result.msgList.length}`)
        return result
      } catch (error) {
        log('warn', `QQ unread history direction failed conversation=${conversation.id} direction=${queryOrder ? 'before' : 'after'} durationMs=${Date.now() - started}`, error)
        return undefined
      }
    }
    const [before, after] = await withTimeout(
      Promise.all([call(true), call(false)]),
      450,
      'QQ unread history request timed out',
    )
    // QQ 在返回最后一页非空消息的同时会带上 kNoMoreMsg (2004000)，只要 msgList 非空即视为有效。
    const successful = [before, after].filter((item) => item && (item.result === 0 || item.msgList.length > 0))
    if (!successful.length) {
      return ( before ?? after ?? { result: -1, errMsg: 'unread history unavailable', msgList: [], }
      )
    }
    const records = new Map<string, MsgRecord>()
    for (const result of successful) {
      for (const record of result!.msgList) records.set(record.msgId, record)
    }
    const msgList = [...records.values()]
      .sort((left, right) => Number(right.msgTime) - Number(left.msgTime))
      .slice(0, limit)
    const previous = before?.result === 0
      ? before.msgList
        .filter((record) => record.msgSeq !== unreadSeq)
        .sort((left, right) => Number(right.msgTime) - Number(left.msgTime))[0]
      : undefined
    if (previous) {
      const readInboxMaxMessage = await this.mapMessagePrepared(previous)
      this.rememberMessage(readInboxMaxMessage)
      this.mergeConversation({ ...conversation, readInboxMaxMessage })
      log('info', `native API complete name=readMarker conversation=${conversation.id} firstUnreadSeq=${unreadSeq} readMessage=${readInboxMaxMessage.id}`)
    }
    return { result: 0, errMsg: '', msgList }
  }

  async deleteMessages(conversation: QQConversation, ids: string[], forEveryone: boolean): Promise<void> {
    const service = this.requireMsgService()
    const peer = contact(conversation)
    log('info', `native API start name=${forEveryone ? 'recallMsg' : 'deleteMsg'} conversation=${conversation.id} messages=${ids.join(',')}`)
    const result = forEveryone
      ? await service.recallMsg(peer, ids)
      : await service.deleteMsg(peer, ids)
    if (result.result !== 0) throw new Error(`${forEveryone ? 'recallMsg' : 'deleteMsg'}: ${result.errMsg} (${result.result})`)
    log('info', `native API complete name=${forEveryone ? 'recallMsg' : 'deleteMsg'} conversation=${conversation.id} result=${result.result} err=${JSON.stringify(result.errMsg)}`)
  }

  async forwardMessages(
    source: QQConversation,
    ids: string[],
    destination: QQConversation,
    merged = false,
    originRequestId?: string,
  ): Promise<QQMessage[]> {
    if (!ids.length) return []
    const service = this.requireMsgService()
    const before = new Set((await this.latestRecords(destination, 50)).map((record) => record.msgId))
    const startedAt = Math.floor(Date.now() / 1000)
    const api = merged ? 'multiForwardMsg' : 'forwardMsg'
    log('info', `native API start name=${api} from=${source.id} to=${destination.id} messages=${ids.join(',')}`)
    const pendingForward = {
      conversationId: conversationId(destination.chatType, destination.peerUid),
      startedAt,
      merged,
      expectedCount: merged ? 1 : ids.length,
      messageIds: new Set<string>(),
      originRequestId,
    }
    this.pendingForwards.push(pendingForward)
    try {
      let result: { result: number, errMsg: string }
      if (merged) {
        if (!service.multiForwardMsgWithComment && !service.multiForwardMsg) {
          throw new Error('multiForwardMsg is unavailable in this QQNT build')
        }
        const records = await service.getMsgsByMsgId(contact(source), ids)
        if (records.result !== 0) throw new Error(`getMsgsByMsgId: ${records.errMsg} (${records.result})`)
        const byId = new Map(records.msgList.map((record) => [record.msgId, record]))
        const messages = orderMergedForwardIds(ids, byId).map((msgId) => {
          const record = byId.get(msgId)
          return {
            msgId,
            senderShowName: record
              ? record.sendRemarkName || record.sendMemberName || record.sendNickName || record.senderUin
              : undefined,
          }
        })
        result = service.multiForwardMsgWithComment
          ? await service.multiForwardMsgWithComment(
            messages, contact(source), contact(destination), [], new Map(),
          )
          : await service.multiForwardMsg!(messages, contact(source), contact(destination))
      } else {
        result = await service.forwardMsg(ids, contact(source), [contact(destination)], new Map())
      }
      if (result.result !== 0) throw new Error(`${api}: ${result.errMsg} (${result.result})`)
      const messages = await this.waitForForwardedMessages(
        destination, before, merged ? 1 : ids.length, startedAt, merged,
      )
      for (const message of messages) {
        this.rememberClaimedSendMessage(message.id)
        this.rememberMessageOrigin(message.id, originRequestId)
      }
      log('info', `native API complete name=${api} from=${source.id} to=${destination.id} result=${result.result} messages=${messages.map((item) => item.id).join(',')} err=${JSON.stringify(result.errMsg)}`)
      return messages.map((message) => ({ ...message, originRequestId: originRequestId ?? message.originRequestId }))
    } finally {
      const index = this.pendingForwards.indexOf(pendingForward)
      if (index >= 0) this.pendingForwards.splice(index, 1)
    }
  }

  /** 入参归一化：纯数字视为 QQ 号，先查内部缓存反查 uid，未命中再用 UixConvertService 转换并回写缓存；其余输入视为 uid 原样通过。 */
  private async resolveUserId(input: string): Promise<string> {
    const trimmed = input?.trim()
    if (!trimmed) throw new Error('user id is required')
    if (!/^\d+$/.test(trimmed)) return trimmed
    for (const user of this.users.values()) {
      if (user.numericId === trimmed || user.id === trimmed) return user.id
    }
    for (const user of this.seenUsers.values()) {
      if (user.numericId === trimmed || user.id === trimmed) return user.id
    }
    const converted = await retryTransientInvalidArgument(
      () => this.requireSession().getUixConvertService().getUid(new Set([trimmed])),
    )
    const uid = converted.uidInfo.get(trimmed)
    if (!uid) throw new Error(`QQ number ${trimmed} could not be resolved to a UID`)
    if (uid !== trimmed) this.rememberSeenUser({ id: uid, numericId: trimmed, name: trimmed })
    return uid
  }

  /**
  * Satori's id space is numeric QQ numbers, but the wire mention element needs
  * the NT uid. Rewrite every plain-number mention userId to its uid in place
  * (keeping the number as numericId) before the send parts are built.
  */
  private async resolveNumericMentions(part: QQTextPart): Promise<void> {
    for (const entity of part.entities ?? []) {
      if (entity.type === 'mention' && /^\d+$/.test(entity.userId)) {
        if (!entity.numericId) entity.numericId = entity.userId
        entity.userId = await this.resolveUserId(entity.userId)
      }
    }
  }

  async getUser(uidInput: string): Promise<{
    id: string, numericId?: string, name: string, avatarUrl?: string, signature?: string,
    avatar?: QQMedia, bot?: true
  } | undefined> {
    if (!uidInput.trim()) return undefined
    const uid = await this.resolveUserId(uidInput)
    let cached = this.seenUsers.get(uid) ?? this.users.get(uid)
    if (cached && (isFallbackUserName(cached) || cached.signature === undefined)) {
      await this.ensureUserProfiles([uid]).catch((error) =>
        log('error', `QQ profile resolve failed uid=${uid}; using cached fallback`, error))
      cached = this.seenUsers.get(uid) ?? this.users.get(uid)
    }
    if (cached) { return { ...cached,
        name: firstUsefulTitle(
          cached.numericId ?? cached.id,
          cached.name,
          cached.numericId,
          cached.id,
        ), avatar: await this.userAvatar(uid, false),
        ...this.robotField(uid, cached.numericId),
      } }
    let numericId: string | undefined
    try {
      const numeric = await withTimeout(
        retryTransientInvalidArgument(
          () => Promise.resolve().then(() => this.requireSession().getUixConvertService().getUin(new Set([uid]))),
        ),
        this.userResolveTimeoutMs,
        `QQ user resolve timed out: ${uid}`,
      )
      numericId = numeric.uinInfo.get(uid)
    } catch (error) {
      log('error', `QQ user resolve failed uid=${uid}; using opaque fallback`, error)
    }
    const user = { id: uid, numericId, name: numericId ?? uid }
    this.rememberSeenUser(user)
    await this.ensureUserProfiles([uid]).catch((error) =>
      log('error', `QQ profile resolve failed uid=${uid}; using opaque fallback`, error))
    const resolved = this.seenUsers.get(uid) ?? user
    return {
      ...resolved,
      name: firstUsefulTitle(
        resolved.id,
        resolved.name,
        resolved.numericId,
        resolved.id,
      ),
      avatar: await this.userAvatar(uid, false),
      ...this.robotField(uid, resolved.numericId),
    }
  }

  async getReactionCatalog(): Promise<QQReactionContext> {
    if (!this.reactionDefinitions.length) {
      await withTimeout(this.loadReactionCatalogOnce(), 5_000, 'QQ reaction catalog request timed out')
    }
    return { available: this.reactionDefinitions, reactions: [], maxSelected: 20 }
  }

  async openReactionResource(
    reactionKey: string,
    range: { offset?: number, limit?: number } = {},
  ): Promise<{ stream: Readable, mimeType: string, size: number, offset: number, length: number } | undefined> {
    if (!this.reactionDefinitions.length) await this.getReactionCatalog()
    const resource = this.reactionAssets.get(reactionKey)
    if (!resource) return
    let bytes: Buffer | undefined
    if (resource.path) {
      if (!existsSync(resource.path)) return
    } else if (resource.url) {
      const meta = await this.resolveReactionAssetMeta(reactionKey).catch(() => undefined)
      let cached = this.reactionRemoteCache.get(reactionKey)
      if (cached && meta && cached.version !== meta.version) {
        log('info', `QQ reaction asset payload refreshed key=${reactionKey} version=${cached.version}->${meta.version}`)
        this.reactionRemoteCache.delete(reactionKey)
        cached = undefined
      }
      bytes = cached?.bytes
      if (!bytes) {
        bytes = await this.fetchReactionAssetPayload(reactionKey, resource.url)
        if (!bytes) return
      }
      const sniffed = sniffFaceImage(bytes)
      if (sniffed) resource.mimeType = sniffed.mimeType
      this.rememberReactionAssetMetadata(reactionKey, {
        size: bytes.length,
        version: faceAssetVersion(bytes),
        mimeType: resource.mimeType,
        width: sniffed?.width,
        height: sniffed?.height,
        source: 'payload',
      })
    } else return
    const size = bytes?.length ?? statSync(resource.path!).size
    if (resource.path) {
      this.rememberReactionAssetMetadata(reactionKey, {
        size,
        version: Math.trunc(statSync(resource.path).mtimeMs),
        mimeType: resource.mimeType,
        ...this.reactionAssetGeometry(reactionKey),
        source: 'path',
      })
    }
    const offset = Math.max(0, Math.trunc(range.offset ?? 0))
    const available = Math.max(0, size - offset)
    const requested = range.limit === undefined ? available : Math.max(0, Math.trunc(range.limit))
    const length = Math.min(available, requested)
    return {
      stream: length
        ? bytes
          ? Readable.from(bytes.subarray(offset, offset + length))
          : createReadStream(resource.path!, { start: offset, end: offset + length - 1 })
        : Readable.from([]),
      mimeType: resource.mimeType,
      size,
      offset,
      length,
    }
  }

  /** 解析回应表情资源的字节长度与版本（ZIP 包优先通过尾部 Range 请求读取 central directory）。 */
  async resolveReactionAssetMeta(
    reactionKey: string,
    options: { maxAgeMs?: number } = {},
  ): Promise<ReactionAssetMetadata | undefined> {
    if (!this.reactionDefinitions.length) await this.getReactionCatalog()
    const cached = this.reactionAssetMetadata.get(reactionKey)
    const maxAgeMs = options.maxAgeMs ?? REACTION_ASSET_META_TTL_MS
    if (cached && (maxAgeMs === Number.POSITIVE_INFINITY || Date.now() - cached.resolvedAt <= maxAgeMs)) {
      return cached.meta
    }
    const asset = this.reactionAssets.get(reactionKey)
    if (!asset) return undefined
    const meta = asset.path
      ? this.localReactionAssetMetadata(asset, this.reactionAssetGeometry(reactionKey))
      : asset.url
        ? await this.remoteReactionAssetMetadata(reactionKey, asset)
        : undefined
    if (!meta) return undefined
    this.rememberReactionAssetMetadata(reactionKey, meta)
    return meta
  }

  /** 回应栏使用无画布宽高的方形小图标（`<id>.png`），不选宽幅大表情（`<id>_0.png`）。 */
  private reactionAssetTarget(reactionKey: string): FaceAssetTarget {
    return this.faceIconTarget(systemFaceIdFromReactionKey(reactionKey))
  }

  private faceCanvasTarget(faceId: string): FaceAssetTarget {
    const canvas = this.faceCanvasGeometry.get(faceId)
    return { faceId, width: canvas?.width, height: canvas?.height }
  }

  private faceIconTarget(faceId: string | undefined): FaceAssetTarget {
    return { faceId }
  }

  private localReactionAssetMetadata(
    asset: ReactionAsset,
    geometry: { width?: number, height?: number } = {},
  ): ReactionAssetMetadata | undefined {
    if (!asset.path || !existsSync(asset.path)) return undefined
    const info = statSync(asset.path)
    return {
      size: info.size, version: Math.trunc(info.mtimeMs), mimeType: asset.mimeType,
      ...geometry, source: 'path',
    }
  }

  private reactionAssetGeometry(reactionKey: string): { width?: number, height?: number } {
    const definition = this.reactionByKey.get(reactionKey)
    const resource = definition?.presentation.type === 'custom' ? definition.presentation.resource : undefined
    return { width: resource?.width, height: resource?.height }
  }

  private async remoteReactionAssetMetadata(
    reactionKey: string,
    asset: ReactionAsset,
  ): Promise<ReactionAssetMetadata | undefined> {
    if (!asset.url) return undefined
    const target = this.reactionAssetTarget(reactionKey)
    const tail = await this.fetchReactionBundleTail(asset.url, reactionKey)
    const directory = tail ? resolveFaceAssetMetaFromDirectory(tail.directory, target) : undefined
    if (directory) {
      return {
        size: directory.size,
        version: directory.version,
        mimeType: asset.mimeType,
        entry: directory.name,
        ...this.reactionAssetGeometry(reactionKey),
        source: 'bundle',
      }
    }
    const payload = tail?.payload ?? await this.fetchReactionAssetPayload(reactionKey, asset.url)
    if (!payload) return undefined
    const image = resolveFaceAssetImage(payload, target)
    if (!image) return undefined
    return {
      size: image.bytes.length,
      version: faceAssetVersion(image.bytes),
      mimeType: image.mimeType,
      width: image.width,
      height: image.height,
      source: 'payload',
    }
  }

  /** 请求 ZIP 包尾部以读取 central directory；若 CDN 忽略 Range 返回全量包则顺带解压并缓存。 */
  private async fetchReactionBundleTail(
    url: string,
    reactionKey: string,
  ): Promise<{ directory: Buffer, payload?: Buffer } | undefined> {
    try {
      const response = await fetch(url, { headers: { range: `bytes=-${REACTION_BUNDLE_TAIL_BYTES}` } })
      if (!response.ok) return undefined
      const body = Buffer.from(await response.arrayBuffer())
      if (!body.length) return undefined
      if (response.status === 206) return { directory: body }
      const payload = this.resolveReactionAssetPayload(reactionKey, body)
      this.reactionRemoteCache.set(reactionKey, { bytes: payload, version: faceAssetVersion(payload) })
      return { directory: body, payload }
    } catch (error) {
      log('warn', `remote QQ reaction metadata unavailable key=${reactionKey} url=${url}`, error)
      return undefined
    }
  }

  private async fetchReactionAssetPayload(reactionKey: string, url: string): Promise<Buffer | undefined> {
    const cached = this.reactionRemoteCache.get(reactionKey)
    if (cached) return cached.bytes
    try {
      const response = await fetch(url)
      if (!response.ok) return undefined
      const payload = this.resolveReactionAssetPayload(reactionKey, Buffer.from(await response.arrayBuffer()))
      this.reactionRemoteCache.set(reactionKey, { bytes: payload, version: faceAssetVersion(payload) })
      return payload
    } catch (error) {
      log('warn', `remote QQ reaction asset unavailable key=${reactionKey} url=${url}`, error)
      return undefined
    }
  }

  private rememberReactionAssetMetadata(reactionKey: string, meta: ReactionAssetMetadata): void {
    const cached = this.reactionAssetMetadata.get(reactionKey)
    if (cached && cached.meta.source !== 'path' && cached.meta.version !== meta.version) {
      log('warn', `QQ reaction asset changed key=${reactionKey} size=${cached.meta.size}->${meta.size} version=${cached.meta.version}->${meta.version}`)
      this.reactionRemoteCache.delete(reactionKey)
    }
    this.reactionAssetMetadata.set(reactionKey, { meta, resolvedAt: Date.now() })
  }

  private resolveReactionAssetPayload(reactionKey: string, payload: Buffer): Buffer {
    const image = resolveFaceAssetImage(payload, this.reactionAssetTarget(reactionKey))
    if (image) return image.bytes
    if (isZipPayload(payload)) {
      log('warn', `QQ face bundle for ${reactionKey} carried no usable image; serving the archive`)
    }
    return payload
  }

  async resolveStickerAssetMeta(reference: QQStickerReference): Promise<{
    size: number
    version: number
    mimeType: string
    width?: number
    height?: number
    source: 'path' | 'bundle'
  } | undefined> {
    if (reference.kind !== 'sysface') return undefined
    const faceId = String(reference.faceId ?? '').trim()
    if (!faceId) return undefined
    const entry = await this.resolveFaceAssetEntry(faceId, {
      animated: reference.animated === true,
      url: reference.url,
    })
    if (!entry) return undefined
    return {
      size: entry.size,
      version: entry.version,
      mimeType: entry.mimeType,
      ...(entry.width === undefined ? {} : { width: entry.width }),
      ...(entry.height === undefined ? {} : { height: entry.height }),
      source: entry.kind === 'path' ? 'path' : 'bundle',
    }
  }

  async listFaceCatalog(): Promise<Array<{
    faceId: string
    name?: string
    source: 'local' | 'remote'
    mimeType?: string
    url?: string
  }>> {
    await this.getReactionCatalog().catch(() => undefined)
    const faces: Array<{
      faceId: string
      name?: string
      source: 'local' | 'remote'
      mimeType?: string
      url?: string
    }> = []
    for (const [key, asset] of this.reactionAssets) {
      const faceId = systemFaceIdFromReactionKey(key)
      if (!faceId) continue
      const definition = this.reactionByKey.get(key)
      const local = this.localFaceAsset(faceId, this.faceIconTarget(faceId))
      const mimeType = local?.mimeType ?? asset.mimeType
      faces.push({
        faceId,
        ...(definition?.title ? { name: definition.title } : {}),
        source: local ? 'local' : 'remote',
        ...(mimeType ? { mimeType } : {}),
        ...(asset.url ? { url: asset.url } : {}),
      })
    }
    return faces.sort((left, right) => Number(left.faceId) - Number(right.faceId))
  }

  /** 按内置 `sysface_res`、账号缓存目录 `EmojiSystermResource`、CDN ZIP 包的顺序查找系统表情资源。 */
  private async resolveFaceAssetEntry(
    faceId: string,
    options: { animated?: boolean, url?: string } = {},
  ): Promise<FaceAssetEntry | undefined> {
    const cached = this.faceAssetEntries.get(faceId)
    if (cached && Date.now() - cached.resolvedAt <= FACE_ASSET_META_TTL_MS) return cached.entry
    const pending = this.faceAssetLookups.get(faceId)
    if (pending) return pending
    let lookup!: Promise<FaceAssetEntry | undefined>
    lookup = this.lookupFaceAssetEntry(faceId, options).finally(() => {
      if (this.faceAssetLookups.get(faceId) === lookup) this.faceAssetLookups.delete(faceId)
    })
    this.faceAssetLookups.set(faceId, lookup)
    const entry = await lookup
    if (entry) this.faceAssetEntries.set(faceId, { entry, resolvedAt: Date.now() })
    return entry
  }

  private async lookupFaceAssetEntry(
    faceId: string,
    options: { animated?: boolean, url?: string },
  ): Promise<FaceAssetEntry | undefined> {
    if (!this.reactionDefinitions.length) await this.getReactionCatalog().catch(() => undefined)
    const target = this.faceCanvasTarget(faceId)
    const local = this.localFaceAsset(faceId, target)
    if (local) return local
    for (const url of this.faceResourceUrls(faceId, options)) {
      const image = await this.fetchFaceResourceImage(faceId, url, { ...target, animated: options.animated })
      if (!image) continue
      this.faceResourceUrlOverrides.set(faceId, url)
      return {
        kind: 'bytes',
        bytes: image.bytes,
        mimeType: image.mimeType,
        size: image.bytes.length,
        version: faceAssetVersion(image.bytes),
        ...(image.width === undefined ? {} : { width: image.width }),
        ...(image.height === undefined ? {} : { height: image.height }),
      }
    }
    return undefined
  }

  private localFaceAsset(faceId: string, target: FaceAssetTarget = {}): FacePathAsset | undefined {
    let fallback: FacePathAsset | undefined
    for (const path of this.localFaceFileCandidates(faceId, target)) {
      const info = statSync(path, { throwIfNoEntry: false })
      if (!info?.size) continue
      const sniffed = faceImageMimeType(path)
      if (!sniffed) continue
      const asset: FacePathAsset = {
        kind: 'path',
        path,
        mimeType: sniffed.mimeType,
        size: info.size,
        version: Math.trunc(info.mtimeMs),
        ...(sniffed.width === undefined ? {} : { width: sniffed.width }),
        ...(sniffed.height === undefined ? {} : { height: sniffed.height }),
      }
      // 内置 `apng` 目录偶有静态 PNG 占位，优先继续查找真正的 APNG 动图。
      if (asset.mimeType === 'image/apng') return asset
      fallback ??= asset
    }
    return fallback
  }

  private localFaceFileCandidates(faceId: string, target: FaceAssetTarget = {}): string[] {
    if (!/^\d{1,12}$/.test(faceId)) return []
    const variant = faceGeometryIsSquare(target.width, target.height) ? '' : '_0'
    const alternative = variant === '' ? '_0' : ''
    const candidates: string[] = []
    const resourceRoot = this.localFaceResourceRoot()
    if (resourceRoot) {
      candidates.push(
        join(resourceRoot, 'apng', `s${faceId}.png`),
        join(resourceRoot, 'static', `s${faceId}.png`),
      )
    }
    for (const root of this.localFaceCacheRoots()) {
      candidates.push(
        join(root, faceId, 'apng', `${faceId}${variant}.png`),
        join(root, faceId, 'png', `${faceId}${variant}.png`),
        join(root, faceId, 'apng', `${faceId}${alternative}.png`),
        join(root, faceId, 'png', `${faceId}${alternative}.png`),
      )
    }
    return candidates.filter((path) => existsSync(path))
  }

  private faceResourceUrls(
    faceId: string,
    options: { animated?: boolean, url?: string },
  ): string[] {
    const urls: string[] = []
    const push = (url: string | undefined) => {
      if (url && !urls.includes(url)) urls.push(url)
    }
    const animated = options.animated === true
    for (const source of [
      options.url,
      this.faceResourceUrlOverrides.get(faceId),
      this.reactionAssets.get(reactionKey('1', faceId))?.url,
    ]) {
      if (!source) continue
      // `adv` 包为动图，`base` 包为静态图。
      const animatedUrl = advancedFaceResourceUrl(source)
      if (animated) push(animatedUrl)
      push(source)
      if (!animated) push(animatedUrl)
    }
    for (const candidate of faceResourceProbeUrls(faceId, animated, this.knownFaceResourceUrls())) {
      push(candidate)
    }
    return urls
  }

  private knownFaceResourceUrls(): string[] {
    const urls = new Set<string>(this.faceResourceUrlOverrides.values())
    for (const asset of this.reactionAssets.values()) if (asset.url) urls.add(asset.url)
    return [...urls]
  }

  private localFaceResourceRoot(): string | undefined {
    this.localFaceRoots ??= this.findLocalFaceRoots()
    return this.localFaceRoots.resource
  }

  private localFaceCacheRoots(): string[] {
    this.localFaceRoots ??= this.findLocalFaceRoots()
    return this.localFaceRoots.caches
  }

  private findLocalFaceRoots(): { resource?: string, caches: string[] } {
    const resources = new Set<string>()
    const caches = new Set<string>()
    const add = (base: string | undefined) => {
      if (!base) return
      for (const prefix of ['global', 'qqnt-bridge-injection/global', '']) {
        const baseDir = prefix ? join(base, prefix) : base
        resources.add(join(baseDir, 'nt_data', 'Emoji', 'emoji-resource', 'sysface_res'))
        caches.add(join(baseDir, 'nt_data', 'Emoji', 'BaseEmojiSyastems', 'EmojiSystermResource'))
      }
      resources.add(join(base, 'Emoji', 'emoji-resource', 'sysface_res'))
      caches.add(join(base, 'Emoji', 'BaseEmojiSyastems', 'EmojiSystermResource'))
    }
    add(process.env.XDG_CONFIG_HOME)
    add(process.env.HOME ? join(process.env.HOME, '.config') : undefined)
    // Linux QQ 可能不提供 `userPath`，扫描配置目录下的 `nt_qq_<hash>` 账号目录以定位缓存。
    for (const base of [process.env.XDG_CONFIG_HOME, process.env.HOME ? join(process.env.HOME, '.config') : undefined]) {
      if (!base) continue
      for (const profile of ['qqnt-bridge-injection', 'QQ']) {
        const profileRoot = join(base, profile)
        let entries: string[] = []
        try {
          entries = readdirSync(profileRoot)
        } catch {
          continue
        }
        for (const entry of entries) {
          if (/^nt_qq_[0-9a-f]+$/i.test(entry)) {
            caches.add(join(profileRoot, entry, 'nt_data', 'Emoji', 'BaseEmojiSyastems', 'EmojiSystermResource'))
          }
        }
      }
    }
    let current = this.config?.userPath
    for (let depth = 0; depth < 8 && current; depth++) {
      add(current)
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
    return {
      resource: [...resources].find((candidate) => existsSync(candidate)),
      caches: [...caches].filter((candidate) => existsSync(candidate)),
    }
  }

  private async fetchFaceResourceImage(
    faceId: string,
    url: string,
    target: FaceAssetTarget,
  ): Promise<FaceAssetImage | undefined> {
    const cached = this.faceRemoteImages.get(faceId)
    if (cached && cached.url === url) return cached.image
    let image: FaceAssetImage | undefined
    try {
      const response = await fetch(url)
      if (!response.ok) return undefined
      const payload = Buffer.from(await response.arrayBuffer())
      if (!payload.length) return undefined
      image = resolveFaceAssetImage(payload, { ...target, faceId })
      if (!image && !isZipPayload(payload)) {
        image = sniffFaceImage(payload) ?? {
          bytes: payload,
          mimeType: faceResponseMimeType(url, response.headers.get('content-type')),
        }
      }
      if (!image) {
        log('warn', `QQ face bundle for ${faceId} carried no usable image url=${url}`)
        return undefined
      }
    } catch (error) {
      log('warn', `remote QQ face asset unavailable face=${faceId} url=${url}`, error)
      return undefined
    }
    this.rememberFaceRemoteImage(faceId, url, image)
    return image
  }

  private rememberFaceRemoteImage(faceId: string, url: string, image: FaceAssetImage): void {
    this.faceRemoteImages.set(faceId, { url, image })
    while (this.faceRemoteImages.size > MAX_CACHED_FACE_IMAGES) {
      const oldest = this.faceRemoteImages.keys().next()
      if (oldest.done) break
      this.faceRemoteImages.delete(oldest.value)
    }
  }

  async getMessageReactions(
    conversation: QQConversation,
    messageId: string,
    messageSequence?: string,
  ): Promise<QQReactionState> {
    if (conversation.chatType !== CHAT_GROUP) return { reactions: [], maxSelected: 0 }
    const record = await withTimeout(
      this.getMessageRecord(conversation, messageId, messageSequence),
      5_000,
      'QQ reaction lookup timed out',
    )
    if (!record) return { reactions: [], maxSelected: 20 }
    const message = await this.mapMessagePrepared(record)
    const previous = (this.messages.get(conversation.id) ?? []).find((item) => item.id === messageId)
    if (record.emojiLikesList === undefined && previous?.reactionContext) {
      message.reactionContext = previous.reactionContext
    }
    if (message.reactionContext) {
      message.reactionContext = await this.withReactionActors(conversation, record, message.reactionContext)
    }
    this.rememberMessage(message)
    return message.reactionContext ?? { reactions: [], maxSelected: 20 }
  }

  async getMessageReactionActors(
    conversation: QQConversation,
    messageId: string,
    filterReactionKey: string | undefined,
    offset: string | undefined,
    limit: number,
    messageSequence?: string,
  ): Promise<QQReactionActorPage> {
    if (conversation.chatType !== CHAT_GROUP) {
      return { state: { reactions: [], maxSelected: 0 }, actors: [] }
    }
    const record = await withTimeout(
      this.getMessageRecord(conversation, messageId, messageSequence),
      5_000,
      'QQ reaction lookup timed out',
    )
    if (!record) return { state: { reactions: [], maxSelected: 20 }, actors: [] }
    const message = await this.mapMessagePrepared(record)
    const previous = (this.messages.get(conversation.id) ?? []).find((item) => item.id === messageId)
    const state = record.emojiLikesList === undefined && previous?.reactionContext
      ? previous.reactionContext
      : message.reactionContext ?? { reactions: [], maxSelected: 20 }
    const nativeByKey = new Map((record.emojiLikesList ?? []).map((item) => [
      this.reactionByKey.get(reactionKey(item.emojiType, item.emojiId))?.key
        ?? reactionKey(item.emojiType, item.emojiId),
      item,
    ]))
    const summaries = state.reactions.filter((reaction) =>
      reaction.count > 0 && (filterReactionKey === undefined || reaction.key === filterReactionKey))
    const cursor = decodeReactionActorOffset(offset)
    let index = cursor ? summaries.findIndex((summary) => summary.key === cursor.reactionKey) : 0
    if (cursor && index < 0) throw new Error('invalid reaction actor offset')
    let cookie = cursor?.cookie ?? ''
    const pageLimit = Math.max(1, Math.min(100, Math.trunc(limit)))
    const actors: QQReactionActorPage['actors'] = []
    let nextOffset: string | undefined
    while (index < summaries.length && actors.length < pageLimit) {
      const summary = summaries[index]!
      const native = nativeByKey.get(summary.key)
      if (!native) {
        index++
        cookie = ''
        continue
      }
      const page = await this.getReactionActorsPage(
        conversation, record.msgSeq ?? '', native.emojiId, native.emojiType,
        cookie, pageLimit - actors.length,
      )
      actors.push(...page.actors.map((actor) => ({
        reactionKey: summary.key,
        actor: { userId: actor.tinyId },
      })))
      if (page.nextCookie) {
        cookie = page.nextCookie
        if (actors.length >= pageLimit) {
          nextOffset = encodeReactionActorOffset({ reactionKey: summary.key, cookie })
          break
        }
        continue
      }
      index++
      cookie = ''
      if (actors.length >= pageLimit && index < summaries.length) {
        nextOffset = encodeReactionActorOffset({ reactionKey: summaries[index]!.key, cookie: '' })
      }
    }
    return { state, actors, nextOffset }
  }

  private async withReactionActors(
    conversation: QQConversation,
    record: MsgRecord,
    state: QQReactionState,
    actorLimit?: number,
  ): Promise<QQReactionState> {
    const service = this.requireMsgService()
    if (!service.getMsgEmojiLikesList || !record.msgSeq || actorLimit === 0) return state
    const nativeByKey = new Map((record.emojiLikesList ?? []).map((item) => [
      this.reactionByKey.get(reactionKey(item.emojiType, item.emojiId))?.key
        ?? reactionKey(item.emojiType, item.emojiId),
      item,
    ]))
    const reactions = await mapConcurrent(state.reactions, 4, async (reaction) => {
      const native = nativeByKey.get(reaction.key)
      if (!native || reaction.count <= 0) return reaction
      try {
        const actors = await this.getReactionActors(
          conversation, record.msgSeq!, native.emojiId, native.emojiType, actorLimit,
        )
        return { ...reaction, recentActors: actors.map((actor) => ({ userId: actor.tinyId })) }
      } catch (error) {
        log('error', `reaction actor lookup failed conversation=${conversation.id} message=${record.msgId} emoji=${native.emojiType}:${native.emojiId}`, error)
        return reaction
      }
    })
    return { ...state, reactions }
  }

  private async getReactionActors(
    conversation: QQConversation,
    msgSeq: string,
    emojiId: string,
    emojiType: string,
    limit?: number,
  ): Promise<EmojiLikesUserInfo[]> {
    const actors = new Map<string, EmojiLikesUserInfo>()
    let cookie = ''
    while (limit === undefined || actors.size < limit) {
      const page = await this.getReactionActorsPage(
        conversation, msgSeq, emojiId, emojiType, cookie,
        limit === undefined ? 10 : Math.min(10, limit - actors.size),
      )
      for (const actor of page.actors) if (!actors.has(actor.tinyId)) actors.set(actor.tinyId, actor)
      if (!page.nextCookie) break
      cookie = page.nextCookie
    }
    return [...actors.values()].slice(0, limit)
  }

  private async getReactionActorsPage(
    conversation: QQConversation,
    msgSeq: string,
    emojiId: string,
    emojiType: string,
    cookie: string,
    limit: number,
  ): Promise<{ actors: EmojiLikesUserInfo[], nextCookie?: string }> {
    const service = this.requireMsgService()
    if (!service.getMsgEmojiLikesList || !msgSeq || limit <= 0) return { actors: [] }
    log('info', `native API start name=getMsgEmojiLikesList conversation=${conversation.id} seq=${msgSeq} emoji=${emojiType}:${emojiId}`)
    const result = await service.getMsgEmojiLikesList(
      contact(conversation), msgSeq, emojiId, emojiType, cookie, false, Math.min(100, limit),
    )
    log('info', `native API complete name=getMsgEmojiLikesList conversation=${conversation.id} seq=${msgSeq} emoji=${emojiType}:${emojiId} result=${result.result} actors=${result.emojiLikesList.length} last=${result.isLastPage} err=${JSON.stringify(result.errMsg)}`)
    if (result.result !== 0) throw new Error(`getMsgEmojiLikesList: ${result.errMsg} (${result.result})`)
    const actors = await this.normalizeReactionActors(result.emojiLikesList)
    const nextCookie = !result.isLastPage && result.emojiLikesList.length > 0
      && result.cookie && result.cookie !== cookie
      ? result.cookie
      : undefined
    if (!result.isLastPage && !nextCookie) {
      log('warn', `reaction actor pagination stopped without progress conversation=${conversation.id} seq=${msgSeq} emoji=${emojiType}:${emojiId}`)
    }
    return { actors, nextCookie }
  }

  private async normalizeReactionActors(
    actors: EmojiLikesUserInfo[],
  ): Promise<EmojiLikesUserInfo[]> {
    const numericIds = [...new Set(actors.map((actor) => actor.tinyId).filter((id) => /^\d+$/.test(id)))]
    const opaqueIds = [...new Set(actors.map((actor) => actor.tinyId).filter((id) => !/^\d+$/.test(id)))]
    const [uidInfo, uinInfo] = await Promise.all([
      numericIds.length
        ? retryTransientInvalidArgument(() => this.requireSession().getUixConvertService().getUid(new Set(numericIds)))
          .then((value) => value.uidInfo)
          .catch((error) => {
            log('error', `reaction actor UID conversion failed uins=${numericIds.join(',')}`, error)
            return new Map<string, string>()
          })
        : new Map<string, string>(),
      opaqueIds.length
        ? retryTransientInvalidArgument(() => this.requireSession().getUixConvertService().getUin(new Set(opaqueIds)))
          .then((value) => value.uinInfo)
          .catch((error) => {
            log('error', `reaction actor UIN conversion failed uids=${opaqueIds.join(',')}`, error)
            return new Map<string, string>()
          })
        : new Map<string, string>(),
    ])
    const normalized = new Map<string, EmojiLikesUserInfo>()
    for (const actor of actors) {
      const numericId = /^\d+$/.test(actor.tinyId) ? actor.tinyId : uinInfo.get(actor.tinyId)
      const id = numericId ? (uidInfo.get(numericId) ?? actor.tinyId) : actor.tinyId
      if (normalized.has(id)) continue
      const previous = this.seenUsers.get(id) ?? this.users.get(id)
      this.rememberSeenUser({
        id,
        numericId,
        name: actor.nickName || previous?.name || numericId || id,
        avatarUrl: actor.headUrl || previous?.avatarUrl,
      })
      normalized.set(id, { ...actor, tinyId: id })
    }
    await this.ensureUserProfiles([...normalized.keys()]).catch((error) =>
      log('error', `reaction actor profile resolve failed users=${[...normalized.keys()].join(',')}`, error))
    return [...normalized.values()]
  }

  async setMessageReactions(
    conversation: QQConversation,
    messageId: string,
    reactionKeys: readonly string[],
    messageSequence?: string,
  ): Promise<QQReactionState> {
    if (conversation.chatType !== CHAT_GROUP) throw new Error('QQ reactions are unavailable in direct conversations')
    const service = this.requireMsgService()
    if (!service.setMsgEmojiLikes) throw new Error('QQ reactions are unavailable in this QQNT build')
    const cached = (this.messages.get(conversation.id) ?? []).find((item) => item.id === messageId)
    // `onAddSendMsg` 在 sendStatus=1 时可能携带临时群 msgSeq，写入回应前需轮询至 sendStatus >= 2 的最终记录。
    let record = await withTimeout(
      this.getMessageRecord(conversation, messageId, messageSequence),
      5_000,
      'QQ reaction target refresh timed out',
    ).catch(() => null)
    for (let attempt = 0; record?.sendStatus === 1 && attempt < 8; attempt++) {
      const latest = await this.latestRecords(conversation, 20).catch(() => [])
      const candidate = latest.find((item) => item.msgId === messageId)
      if (candidate && candidate.sendStatus >= 2) {
        record = candidate
        break
      }
      await delay(200)
      record = await this.getMessageRecord(conversation, messageId).catch(() => record)
    }
    const message = record ? await this.mapMessagePrepared(record) : (cached ?? null)
    if (!message) throw new Error(`QQ reaction target not found: ${messageId}`)
    const current = new Set((message.reactionContext?.reactions ?? []).filter((item) => item.selected)
      .map((item) => item.key))
    const desired = new Set(reactionKeys)
    const stateChanged = current.size !== desired.size || [...current].some((key) => !desired.has(key))
    const pendingKey = `${conversation.id}\u0000${message.id}`
    if (stateChanged) {
      const expiresAt = Date.now() + 10_000
      this.pendingReactionDesired.set(pendingKey, { keys: desired, expiresAt })
      const timer = setTimeout(() => {
        const pending = this.pendingReactionDesired.get(pendingKey)
        if (pending?.expiresAt === expiresAt) this.pendingReactionDesired.delete(pendingKey)
      }, 10_000)
      timer.unref?.()
    }
    try {
      for (const key of new Set([...current, ...desired])) {
        if (current.has(key) === desired.has(key)) continue
        const [emojiType, emojiId] = splitReactionKey(key)
        const event = deferred<QQReactionState>()
        this.pendingReactions.set(pendingKey, event)
        let completed = false
        let lastError: unknown
        for (let attempt = 0; !completed && attempt < 5; attempt++) {
          log('info', `native API start name=setMsgEmojiLikes conversation=${conversation.id} message=${message.id} seq=${message.msgSeq ?? message.id} emoji=${emojiType}:${emojiId} selected=${desired.has(key)} attempt=${attempt + 1}`)
          const native = Promise.resolve().then(() => service.setMsgEmojiLikes!(
            contact(conversation), message.msgSeq ?? message.id, emojiId, emojiType, desired.has(key),
          )).then((result) => {
            // 重复添加已存在的回应会返回 65002，视为幂等成功。
            if (result.result === 65002 && desired.has(key)) return
            if (result.result !== 0) throw new Error(`setMsgEmojiLikes: ${result.errMsg} (${result.result})`)
          })
          try {
            await withTimeout(
              Promise.race([native, event.promise.then(() => undefined)]),
              5_000,
              'QQ reaction update timed out',
            )
            completed = true
            log('info', `native API complete name=setMsgEmojiLikes conversation=${conversation.id} message=${message.id} emoji=${emojiType}:${emojiId} selected=${desired.has(key)} attempt=${attempt + 1}`)
          } catch (error) {
            lastError = error
            if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)))
          }
        }
        if (!completed) {
          this.pendingReactionDesired.delete(pendingKey)
          throw lastError
        }
        this.pendingReactions.delete(pendingKey)
      }
      const previous = new Map((message.reactionContext?.reactions ?? []).map((item) => [item.key, item]))
      const reactions = [...new Set([...previous.keys(), ...desired])].flatMap((key) => {
        const item = previous.get(key)
        const wasSelected = item?.selected ?? false
        const selected = desired.has(key)
        const count = Math.max(0, (item?.count ?? 0) + Number(selected) - Number(wasSelected))
        return count || selected ? [{ key, count, selected: selected || undefined }] : []
      })
      message.reactionContext = { reactions, maxSelected: 20 }
      this.rememberMessage(message)
      if (stateChanged) this.dispatch({
        type: 'message-reactions',
        eventId: `reaction-local:${message.id}:${Date.now()}`,
        conversation,
        target: { conversationId: conversation.id, messageId: message.id, targetId: message.id },
        context: message.reactionContext,
        timestamp: Math.floor(Date.now() / 1000),
      })
      return message.reactionContext
    } finally {
      this.pendingReactions.delete(pendingKey)
    }
  }

  async clickInlineKeyboardButton(
    conversation: QQConversation,
    messageId: string,
    buttonId: string,
    callbackData: string,
    botAppid: string,
    messageSequence?: string,
  ): Promise<{ status: number, promptText: string, promptType: number, promptIcon: number }> {
    if (conversation.chatType !== CHAT_C2C && conversation.chatType !== CHAT_GROUP) {
      throw new Error('QQ inline keyboards are unavailable in this conversation')
    }
    if (!buttonId || !botAppid) throw new Error('inline keyboard buttonId and botAppid are required')
    const service = this.requireMsgService()
    if (!service.clickInlineKeyboardButton) {
      throw new Error('QQNT inline keyboard clicks are unavailable in this QQNT build')
    }
    const record = messageSequence
      ? undefined
      : await this.getMessageRecord(conversation, messageId).catch(() => undefined)
    const msgSeq = messageSequence || record?.msgSeq || messageId
    const peerId = conversation.peerUid || conversation.peerUin
    log('info', `native API start name=clickInlineKeyboardButton conversation=${conversation.id} message=${messageId} seq=${msgSeq} button=${buttonId}`)
    const result = await service.clickInlineKeyboardButton({
      guildId: '',
      peerId,
      botAppid,
      msgSeq,
      buttonId,
      callback_data: callbackData,
      dmFlag: conversation.chatType === CHAT_C2C ? 1 : 0,
      chatType: conversation.chatType,
    })
    if (result.result !== 0) {
      throw new Error(`clickInlineKeyboardButton: ${result.errMsg} (${result.result})`)
    }
    log('info', `native API complete name=clickInlineKeyboardButton conversation=${conversation.id} message=${messageId} seq=${msgSeq} button=${buttonId} status=${result.status}`)
    return {
      status: result.status,
      promptText: result.promptText,
      promptType: result.promptType,
      promptIcon: result.promptIcon,
    }
  }

  async getMembers(conversation: QQConversation, cursor?: string, limit = 100): Promise<MemberPage> {
    if (conversation.chatType !== CHAT_GROUP) return { members: [], total: 0 }
    const service = this.requireGroupService()
    this.pruneMemberScenes(service)
    const start = decodeMemberCursor(cursor)
    let scene = start.scene
    if (scene && this.memberScenes.get(scene)?.conversationId !== conversation.id) {
      throw new Error('member cursor expired')
    }
    if (!scene) {
      scene = service.createMemberListScene(conversation.peerUin || conversation.peerUid, `mtproto-${randomUUID()}`)
      this.memberScenes.set(scene, { conversationId: conversation.id, lastUsed: Date.now() })
    } else {
      this.memberScenes.get(scene)!.lastUsed = Date.now()
    }
    const requested = clamp(limit, 1, 500)
    // `getNextMemberList` 在 `num < 30` 时可能误判为最后一页并返回空，固定按 30 条拉取后再按请求窗口切片。
    const nativeLimit = 30
    log('info', `native API start name=getNextMemberList conversation=${conversation.id} scene=${scene} cursor=${cursor ?? ''} limit=${requested} nativeLimit=${nativeLimit}`)
    const listenerPage = deferred<NativeMemberPage>()
    this.pendingMemberPages.set(scene, listenerPage)
    let keepScene = false
    try {
      const nativeStart = { uid: start.uid, index: start.index }
      const response = await service.getNextMemberList(scene, nativeStart, nativeLimit)
      if (response.errCode !== 0) throw new Error(`getNextMemberList: ${response.errMsg} (${response.errCode})`)
      let result = response.result
      // 部分版本首次返回仅含成员 uid 列表，详细资料在 `onMemberListChange` 中异步下发，需等待合并。
      const missingInfos = result.ids.some(({ uid }) => !result.infos.has(uid))
      const shouldAwaitCallback = missingInfos
        || (!result.ids.length && (conversation.participantCount ?? 0) > 0)
      if (shouldAwaitCallback) {
        try {
          const callbackResult = await withTimeout(listenerPage.promise, 3_000, 'QQ member list listener timed out')
          result = mergeNativeMemberPages(result, callbackResult)
          log('info', `native callback selected name=onMemberListChange conversation=${conversation.id} scene=${scene} ids=${callbackResult.ids.length} finish=${callbackResult.finish} merged=${result.ids.length}`)
        } catch (error) {
          log('error', `native member list callback unavailable conversation=${conversation.id} scene=${scene}`, error)
        }
      }
      log('info', `native API complete name=getNextMemberList conversation=${conversation.id} scene=${scene} result=${response.errCode} err=${JSON.stringify(response.errMsg)} ids=${result.ids.length} finish=${result.finish}`)
      const selectedIds = result.ids.slice(0, requested)
      const members = selectedIds.flatMap(({ uid }) => {
        const info = result.infos.get(uid)
        if (!info) return []
        const member = mapMember(info)
        this.rememberSeenUser(member.user)
        const bot = this.robotFlag(member.user.id, member.user.numericId)
        return [bot ? { ...member, user: { ...member.user, bot } } : member]
      })
      const hasMore = selectedIds.length < result.ids.length || !result.finish
      const last = selectedIds.at(-1)
      // 复用原生 scene 以保持分页状态，并检查游标是否前进以防死循环。
      const advances = Boolean(last && (last.uid !== start.uid || last.index !== start.index))
      keepScene = hasMore && advances
      return {
        members,
        total: conversation.participantCount
          ?? (result.finish ? Math.max(0, start.index) + result.ids.length : undefined),
        nextCursor: keepScene ? encodeMemberCursor(last, scene) : undefined,
      }
    } finally {
      this.pendingMemberPages.delete(scene)
      if (!keepScene) {
        this.memberScenes.delete(scene)
        this.destroyMemberScene(service, scene, conversation.id)
      }
    }
  }

  private pruneMemberScenes(service: ReturnType<KernelSession['getGroupService']>): void {
    const now = Date.now()
    for (const [scene, state] of this.memberScenes) {
      if (now - state.lastUsed <= MEMBER_SCENE_TTL_MS && this.memberScenes.size <= MEMBER_SCENE_LIMIT) continue
      this.memberScenes.delete(scene)
      this.destroyMemberScene(service, scene, state.conversationId)
    }
  }

  private destroyMemberScene(
    service: ReturnType<KernelSession['getGroupService']>,
    scene: string,
    conversationId = this.memberScenes.get(scene)?.conversationId ?? '',
  ): void {
    try {
      service.destroyMemberListScene(scene)
      log('info', `native API complete name=destroyMemberListScene conversation=${conversationId} scene=${scene}`)
    } catch (error) {
      log('error', `native member list scene cleanup failed conversation=${conversationId} scene=${scene}`, error)
    }
  }

  async getDirectUrl(locator: QQMediaLocator): Promise<{ url: string, expiresAt: number } | undefined> {
    return this.packetClientForSession().getMediaDirectUrl(locator, this.requireConfig().selfUid)
  }

  private clearVoiceCache(): void {
    this.voicePreparations.clear()
    this.voiceDownloads.clear()
    rmSync(this.voiceCachePath, { recursive: true, force: true })
    rmSync(this.voiceDownloadPath, { recursive: true, force: true })
    mkdirSync(this.voiceCachePath, { recursive: true, mode: 0o700 })
    mkdirSync(this.voiceDownloadPath, { recursive: true, mode: 0o700 })
  }

  private pruneFlashTransferFiles(): void {
    mkdirSync(this.flashTransferPath, { recursive: true, mode: 0o700 })
    void (async () => {
      const entries = await readdir(this.flashTransferPath, { withFileTypes: true })
      await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
        const path = join(this.flashTransferPath, entry.name)
        const info = await stat(path).catch(() => undefined)
        if (info && Date.now() - info.mtimeMs > FLASH_TRANSFER_RETENTION_MS) {
          await rm(path, { recursive: true, force: true })
        }
      }))
    })().catch((error) => log('error', 'flash transfer staging cleanup failed', error))
  }

  private trustedMediaRoots(): string[] {
    return [
      this.config?.userPath,
      process.env.XDG_CONFIG_HOME,
      process.env.HOME ? join(process.env.HOME, '.config') : undefined,
    ].flatMap((root) => {
      try { return typeof root === 'string' && root.length ? [realpathSync(root)] : [] } catch { return [] }
    })
  }

  private trustedVoiceSource(path: string | undefined): PreparedVoiceSource | undefined {
    try {
      const canonical = path && realpathSync(path)
      if (!canonical || ![
        ...this.trustedMediaRoots(), realpathSync(this.voiceDownloadPath),
      ].some((root) => isPathInside(root, canonical))) return
      const info = statSync(canonical)
      return info.isFile() && info.size > 0 ? { path: canonical, size: info.size, mtimeMs: info.mtimeMs } : undefined
    } catch {
      return
    }
  }

  private trustedVoiceCache(path: string | undefined): string | undefined {
    try {
      const canonical = path && realpathSync(path)
      if (!canonical || !isPathInside(realpathSync(this.voiceCachePath), canonical) || !statSync(canonical).isFile()) return
      return canonical
    } catch {
      return
    }
  }

  private mapMedia(record: MsgRecord, element: MsgElement): QQMedia | undefined {
    const media = mapMedia(record, element)
    if (!media?.voice || this.trustedVoiceSource(media.locator.filePath)) return media
    return hasRemoteVoiceIdentity(media.locator)
      ? { ...media, locator: { ...media.locator, filePath: undefined } }
      : undefined
  }

  private async prepareVoiceMedia(media: QQMedia): Promise<QQMedia | undefined> {
    const source = this.trustedVoiceSource(media.locator.filePath) ?? await this.downloadVoiceSource(media.locator)
    if (!source) return
    const key = createHash('sha256').update(source.path).update('\0').update(String(source.size)).update('\0').update(String(source.mtimeMs)).digest('hex')
    let preparation = this.voicePreparations.get(key)
    if (!preparation) {
      preparation = this.convertVoiceMedia(media, source, key)
        .catch((error) => {
          log('warn', `QQ voice conversion failed source=${source.path}`, error)
          return undefined
        })
        .finally(() => this.voicePreparations.delete(key))
      this.voicePreparations.set(key, preparation)
    }
    return preparation
  }

  private async downloadVoiceSource(locator: QQMediaLocator): Promise<PreparedVoiceSource | undefined> {
    const service = this.requireMsgService()
    if (!service.downloadRichMedia || !hasRemoteVoiceIdentity(locator)) return
    const key = `${locator.chatType}\0${locator.peerUid}\0${locator.messageId}\0${locator.elementId}`
    let pending = this.voiceDownloads.get(key)
    if (!pending) {
      pending = (async () => {
        const digest = createHash('sha256').update(key).digest('hex')
        const filePath = join(this.voiceDownloadPath, `${digest}.silk`)
        await rm(filePath, { force: true }).catch(() => undefined)
        service.downloadRichMedia!({
          msgId: locator.messageId,
          peerUid: locator.peerUid,
          chatType: locator.chatType,
          elementId: locator.elementId,
          downloadType: 1,
          thumbSize: 0,
          filePath,
          fileModelId: locator.fileUuid ?? '',
          downSourceType: 0,
          triggerType: 1,
        })
        const deadline = Date.now() + 15_000
        let previousSize = -1
        let stableReads = 0
        while (Date.now() < deadline) {
          const info = await stat(filePath).catch(() => undefined)
          if (info?.isFile() && info.size > 0) {
            if (info.size === previousSize) stableReads++
            else stableReads = 0
            previousSize = info.size
            if (stableReads >= 2) return this.trustedVoiceSource(filePath)
          }
          await delay(50)
        }
        await rm(filePath, { force: true }).catch(() => undefined)
        return undefined
      })().catch((error) => {
        log('warn', `QQ voice download failed message=${locator.messageId} element=${locator.elementId}`, error)
        return undefined
      }).finally(() => this.voiceDownloads.delete(key))
      this.voiceDownloads.set(key, pending)
    }
    return pending
  }

  private deferVoiceMedia(media: QQMedia): QQMedia | undefined {
    const source = this.trustedVoiceSource(media.locator.filePath)
    if (!source) return
    const name = media.name?.replace(/(?:\.[^./\\]+)?$/, '.ogg') || 'voice.ogg'
    return {
      ...media,
      name,
      mimeType: 'audio/ogg',
      // Silk 与转码后的 OGG 大小不同，延迟转码时不提前暴露原始文件大小。
      size: undefined,
      locator: {
        ...media.locator,
        kind: 'voice',
        fileName: name,
        fileSize: undefined,
        filePath: undefined,
        sourcePath: source.path,
        sourceSize: source.size,
        sourceMtimeMs: source.mtimeMs,
      },
    }
  }

  private async prepareVoiceMediaFromLocator(locator: QQMediaLocator): Promise<QQMedia | undefined> {
    const { sourcePath, sourceSize, sourceMtimeMs } = locator
    if (typeof sourcePath !== 'string'
      || typeof sourceSize !== 'number'
      || !Number.isSafeInteger(sourceSize)
      || sourceSize <= 0
      || typeof sourceMtimeMs !== 'number'
      || !Number.isFinite(sourceMtimeMs)) return
    const source = this.trustedVoiceSource(sourcePath)
    if (!source
      || source.path !== sourcePath
      || source.size !== sourceSize
      || source.mtimeMs !== sourceMtimeMs) return
    return this.prepareVoiceMedia({
      id: locator.elementId || `${locator.messageId}:voice`, kind: 'file', voice: true,
      name: locator.fileName || 'voice.ogg', mimeType: 'audio/ogg',
      locator: { ...locator, filePath: source.path },
    })
  }

  private async convertVoiceMedia(media: QQMedia, source: PreparedVoiceSource, key: string): Promise<QQMedia> {
    const outputPath = join(this.voiceCachePath, `${key}.ogg`)
    const existing = this.trustedVoiceCache(outputPath)
    if (!existing) {
      const temporaryPath = `${outputPath}.${randomUUID()}.tmp`
      try {
        try {
          await decodePttTo(source.path, temporaryPath)
        } catch {
          await rm(temporaryPath, { force: true }).catch(() => undefined)
          await transcodePttFallbackTo(source.path, temporaryPath)
        }
        await rename(temporaryPath, outputPath)
      } catch (error) {
        await rm(temporaryPath, { force: true }).catch(() => undefined)
        throw error
      }
    }
    const preparedPath = this.trustedVoiceCache(outputPath)
    if (!preparedPath) throw new Error('prepared QQ voice cache file is unavailable')
    const size = statSync(preparedPath).size
    const name = media.name?.replace(/(?:\.[^./\\]+)?$/, '.ogg') || 'voice.ogg'
    return {
      ...media,
      name,
      mimeType: 'audio/ogg',
      size,
      locator: {
        ...media.locator,
        fileName: name,
        fileSize: String(size),
        filePath: preparedPath,
        sourcePath: source.path,
        sourceSize: source.size,
        sourceMtimeMs: source.mtimeMs,
      },
    }
  }

  private async mapMessagePrepared(
    record: MsgRecord,
    context: MessageMappingContext = {},
  ): Promise<QQMessage> {
    let message = this.mapMessage(record, context)
    let changed = false
    const sender = message.sender
    if (sender && !sender.avatar && sender.id) {
      const avatar = await this.userAvatar(sender.id, false).catch((error) => {
        log('warn', `history sender avatar lookup failed uid=${sender.id}`, error)
        return undefined
      })
      if (avatar && isRenderableAvatar(avatar)) {
        message = { ...message, sender: { ...sender, avatar } }
        changed = true
      }
    }
    const parts = await Promise.all(message.parts.map(async (part) => {
      if (part.type !== 'media' || !part.media.voice) return part
      const media = context.deferVoicePreparation
        ? this.deferVoiceMedia(part.media)
        : await this.prepareVoiceMedia(part.media)
      if (media) {
        changed = true
        return { type: 'media' as const, media }
      }
      changed = true
      return { type: 'text' as const, text: part.media.duration ? `[语音 ${part.media.duration}秒]` : '[语音]' }
    }))
    return changed ? { ...message, parts } : message
  }

  async openMedia(
    locator: QQMediaLocator,
    range: { offset?: number, limit?: number } = {},
  ): Promise<{ stream: Readable, mimeType: string, size: number, offset: number, length: number } | undefined> {
    if (locator.kind === 'voice') {
      let filePath = this.trustedVoiceCache(locator.filePath)
      if (!filePath) {
        const prepared = await this.prepareVoiceMediaFromLocator(locator)
        filePath = this.trustedVoiceCache(prepared?.locator.filePath)
      }
      if (!filePath) return
      const size = statSync(filePath).size
      const offset = Math.max(0, Math.trunc(range.offset ?? 0))
      const available = Math.max(0, size - offset)
      const requested = range.limit === undefined ? available : Math.max(0, Math.trunc(range.limit))
      const length = Math.min(available, requested)
      return {
        stream: length
          ? createReadStream(filePath, { start: offset, end: offset + length - 1 })
          : Readable.from([]),
        mimeType: 'audio/ogg', size, offset, length,
      }
    }
    let filePath: string | undefined
    try {
      filePath = locator.filePath && realpathSync(locator.filePath)
    } catch {
      return
    }
    if (!filePath || !this.trustedMediaRoots().some((root) => isPathInside(root, filePath)) || !statSync(filePath).isFile()) return
    const size = statSync(filePath).size
    const offset = Math.max(0, Math.trunc(range.offset ?? 0))
    const available = Math.max(0, size - offset)
    const requested = range.limit === undefined ? available : Math.max(0, Math.trunc(range.limit))
    const length = Math.min(available, requested)
    return {
      stream: length
        ? createReadStream(filePath, { start: offset, end: offset + length - 1 })
        : Readable.from([]),
      mimeType: locator.kind === 'image'
        ? localImageMimeType(filePath) ?? imageMimeType(locator.fileName, false)
        : fileVideoMimeType(locator.fileName) ?? 'application/octet-stream',
      size,
      offset,
      length,
    }
  }

  private registerListeners(): void {
    const session = this.requireSession()
    const kernel = this.kernel!
    const msgService = session.getMsgService()
    const buddyService = session.getBuddyService()
    const groupService = session.getGroupService()
    const recentService = session.getRecentContactService()
    if (!msgService || !buddyService || !groupService) throw new Error('QQNT kernel services are not initialized yet')
    this.msgService = msgService
    this.buddyService = buddyService
    this.groupService = groupService
    this.recentService = recentService
    const requestListenerGeneration = this.requestAttachmentGeneration
    try {
      this.profileService = session.getProfileService?.()
    } catch {
      this.profileService = undefined
    }
    try {
      this.avatarService = session.getAvatarService?.()
    } catch {
      this.avatarService = undefined
    }
    const msgListener = markBridgeListener(makeListener(
      'NodeIKernelMsgListener',
      kernel.NodeIKernelMsgListener,
      {
      onRecvMsg: (value: MsgRecord[] | { msgList: MsgRecord[] }) =>
        void this.onMessages(normalizeMessageRecords(value), 'onRecvMsg'),
      onAddSendMsg: (value: MsgRecord | { msgRecord: MsgRecord }) =>
        void this.onMessages(normalizeSingleMessageRecord(value), 'onAddSendMsg'),
      onMsgInfoListUpdate: (value: MsgRecord[] | { msgList: MsgRecord[] }) =>
        void this.onMessages(normalizeMessageRecords(value), 'onMsgInfoListUpdate'),
      onRecvS2CMsg: (value: unknown) => {
        this.handleNativeReceivePacket(value)
      },
      onMsgRecall: (
        value: number | { chatType: number, peerUid: string, seq: string },
        peerUid?: string,
        seq?: string,
      ) => typeof value === 'object'
        ? this.onRecall(value.chatType, value.peerUid, value.seq)
        : this.onRecall(value, peerUid!, seq!),
      onMsgDelete: (
        value: { chatType: number, peerUid: string } | {
          peer: { chatType: number, peerUid: string }
          msgIds: string[]
        },
        ids?: string[],
      ) => 'peer' in value
        ? this.onDelete(value.peer.chatType, value.peer.peerUid, value.msgIds)
        : this.onDelete(value.chatType, value.peerUid, ids ?? []),
      onRichMediaUploadComplete: (value: FileTransNotifyInfo | { notifyInfo: FileTransNotifyInfo }) => {
        const info = 'notifyInfo' in value ? value.notifyInfo : value
        const details = `msg=${info.msgId} status=${info.trasferStatus} error=${info.fileErrCode} server=${info.fileSrvErrCode ?? ''} step=${info.step ?? ''}`
        if (info.fileErrCode && info.fileErrCode !== '0') {
          log('error', `QQ media upload failed ${details}: ${info.clientMsg || info.fileErrMsg}`)
        } else {
          log('info', `QQ media upload completed ${details}`)
        }
      },
      onGroupFileInfoUpdate: (value: GroupFileListResult | { groupFileListResult: GroupFileListResult }) => {
        const result = 'groupFileListResult' in value ? value.groupFileListResult : value
        const pending = this.pendingGroupFilePage
        if (!pending) return
        const peerIds = new Set(result.item.map((item) => item.peerId).filter(Boolean))
        if (peerIds.size && !peerIds.has(pending.groupCode)) return
        pending.result.resolve(result)
      },
      onContactUnreadCntUpdate: (
        value: Map<number, Map<string, NativeUnreadCountEntry>> | {
          newUnreadCntInfos?: Map<number, Map<string, NativeUnreadCountEntry>>
        },
      ) => {
        const outer = value instanceof Map ? value : value?.newUnreadCntInfos
        if (outer instanceof Map) this.handleContactUnreadCntUpdate(outer)
      },
      onMsgBoxChanged: (value: ContactMsgBoxInfo[] | { contactMsgBoxInfos?: ContactMsgBoxInfo[] }) => {
        const items = Array.isArray(value) ? value : value?.contactMsgBoxInfos
        if (Array.isArray(items)) this.handleMsgBoxChanged(items)
      },
      onDraftUpdate: (
        peerOrPayload: { chatType: number, peerUid: string } | {
          peer?: { chatType: number, peerUid: string }
          msgElements?: MsgElement[]
          draftTime?: string
        },
        msgElements?: MsgElement[],
        draftTime?: string,
      ) => {
        if (!peerOrPayload || typeof peerOrPayload !== 'object') return
        if ('peer' in peerOrPayload && peerOrPayload.peer) {
          this.handleDraftUpdate(peerOrPayload.peer, peerOrPayload.msgElements ?? [], peerOrPayload.draftTime)
        } else if ('chatType' in peerOrPayload && 'peerUid' in peerOrPayload) {
          this.handleDraftUpdate(peerOrPayload, msgElements ?? [], draftTime)
        }
      },
      onEmojiResourceUpdate: () => {
        this.scheduleFavoriteStickerCheck()
      },
      },
    ))
    this.listenerId = msgService.addKernelMsgListener(msgListener)
    log('info', `native listener registered service=message id=${this.listenerId || '<empty>'}`)
    const buddyListener = markBridgeListener(makeListener('NodeIKernelBuddyListener', kernel.NodeIKernelBuddyListener, {
      onBuddyListChange: (value: NativeFriendGroup[] | {
        data: NativeFriendGroup[]
      }) => {
        const categories = Array.isArray(value) ? value : value.data
        log('info', `buddy list update received: ${categories.reduce((sum, item) => sum + item.buddyList.length, 0)} users`)
        this.replaceBuddySnapshot(categories)
        this.enrichBuddyNames()
      },
      onBuddyInfoChange: (value: Map<string, ProfileSimpleInfo> | { infos: Map<string, ProfileSimpleInfo> }) => {
        const infos = value instanceof Map ? value : value.infos
        log('info', `buddy info update received: ${infos.size} users`)
        // `onBuddyInfoChange` 也会推送群成员等非好友资料，仅在已存在于 `this.users` 时更新联系人。
        for (const buddy of infos.values()) {
          this.rememberSeenUser({
            id: buddy.uid,
            numericId: buddy.uin,
            name: buddy.remark || buddy.nick || buddy.uin,
            avatarUrl: buddy.avatarUrl,
          })
          if (this.users.has(buddy.uid)) this.upsertBuddy(buddy, true)
        }
      },
      onBlockChanged: (value: Map<string, boolean> | { blockInfos?: Map<string, boolean> }) => {
        const infos = value instanceof Map ? value : value?.blockInfos
        if (!(infos instanceof Map)) return
        for (const [uid, blocked] of infos) {
          if (uid && typeof blocked === 'boolean') this.updateBlockedUid(uid, blocked, true)
        }
      },
      onBuddyReqChange: (value: { unreadNums?: unknown, buddyReqs?: unknown } | unknown[]) => {
        if (requestListenerGeneration !== this.requestAttachmentGeneration || this.buddyService !== buddyService) return
        if (this.consumeBuddyRequests(value)) this.resolveRequestUpdates('buddy')
      },
      onDoubtBuddyReqChange: (value: DoubtBuddyReqChange) => {
        if (requestListenerGeneration !== this.requestAttachmentGeneration || this.buddyService !== buddyService) return
        if (!value?.reqId || !this.activeDoubtRequestIds.has(value.reqId)) return
        if (this.consumeDoubtBuddyRequests(value, value.reqId)) {
          this.resolveRequestUpdates(`doubt:${value.reqId}`)
        }
      },
    }))
    this.buddyListenerId = buddyService.addKernelBuddyListener(buddyListener)
    log('info', `native listener registered service=buddy id=${this.buddyListenerId || '<empty>'}`)
    if (this.profileService) {
      const profileListener = markBridgeListener(makeListener(
        'NodeIKernelProfileListener',
        kernel.NodeIKernelProfileListener,
        {
          onProfileSimpleChanged: (value: Map<string, ProfileSimpleInfo> | {
            profiles: Map<string, ProfileSimpleInfo>
          }) => {
            const profiles = value instanceof Map ? value : value.profiles
            log('info', `profile update received: ${profiles.size} users`)
            for (const profile of profiles.values()) this.upsertProfile(profile)
          },
          onUserDetailInfoChanged: (value: UserProfileDetail | { profiles?: UserProfileDetail[] } | UserProfileDetail[]) => {
            const details = Array.isArray(value) ? value
              : value && Array.isArray((value as { profiles?: UserProfileDetail[] }).profiles)
                ? (value as { profiles: UserProfileDetail[] }).profiles
                : [value as UserProfileDetail]
            for (const detail of details) {
              if (typeof detail?.uid !== 'string' || !detail.uid) continue
              const level = detail.commonExt?.qqLevel
              if (typeof level === 'number' && level > 0) this.userLevels.set(detail.uid, level)
              if (typeof detail.uin === 'string' && /^\d+$/u.test(detail.uin) && detail.uin !== '0') {
                this.userQqNumbers.set(detail.uid, detail.uin)
              }
              this.pendingUserLevels.get(detail.uid)?.resolve()
              this.applyRequesterLevel(detail.uid)
            }
          },
        },
      ))
      this.profileListenerId = this.profileService.addKernelProfileListener(profileListener)
      log('info', `native listener registered service=profile id=${this.profileListenerId || '<empty>'}`)
    }
    const groupListener = markBridgeListener(
      makeListener(
        'NodeIKernelGroupListener', kernel.NodeIKernelGroupListener, {
      onGroupsMsgMaskResult: (items: GroupMsgMaskInfo[]) => {
        if (!Array.isArray(items)) return
        let accepted = 0
        for (const item of items) {
          if (!item?.groupCode || typeof item.msgMask !== 'number') continue
          accepted++
          this.updateGroupMsgMask(item.groupCode, item.msgMask)
        }
        this.groupMsgMasksLoaded = true
        this.resolveGroupMsgMaskUpdates()
        log('info', `group message mask update received entries=${items.length} accepted=${accepted} cached=${this.groupMsgMasks.size}`)
      },
      onGroupListUpdate: (
        value: number | {
          groupList: Array<{
            groupCode: string
            groupName: string
            remarkName?: string
            avatarUrl?: string
            memberCount?: number
            memberRole?: number
          }>
        },
        legacyGroups?: Array<{
          groupCode: string
          groupName: string
          remarkName?: string
          avatarUrl?: string
          memberCount?: number
          memberRole?: number
        }>,
      ) => {
        const groups = typeof value === 'object' && value ? (value.groupList ?? []) : (legacyGroups ?? [])
        log('info', `group list update received: type=${typeof value === 'number' ? value : 'object'} groups=${groups.length}`)
        for (const group of groups) {
          this.upsertGroupProfile(group)
        }
      },
      onGroupDetailInfoChange: (value: GroupProfileInfo | { groupDetail: GroupProfileInfo }) => {
        const group = value && 'groupDetail' in value ? value.groupDetail : value
        if (!group?.groupCode) return
        log('info', `group detail update received: group=${group.groupCode} name=${JSON.stringify(group.groupName || '')}`)
        this.upsertGroupProfile(group)
        this.pendingGroupProfiles.get(group.groupCode)?.resolve()
        this.pendingGroupDetails.get(group.groupCode)?.resolve(group)
      },
      onGroupBulletinChange: (groupCode: string, value: unknown) => {
        log('info', `group bulletin update received: group=${String(groupCode ?? '')}`)
        if (typeof groupCode === 'string') this.pendingBulletins.get(groupCode)?.resolve(value)
      },
      onGetGroupBulletinListResult: (...args: unknown[]) => {
        log('info', `group bulletin list result received: group=${String(args[0] ?? '')}`)
      },
      onGroupAllInfoChange: (value: GroupProfileInfo | { groupAll: GroupProfileInfo }) => {
        const group = value && 'groupAll' in value ? value.groupAll : value
        if (!group?.groupCode) return
        log('info', `group all-info update received: group=${group.groupCode} name=${JSON.stringify(group.groupName || '')}`)
        this.upsertGroupProfile(group)
        this.pendingGroupProfiles.get(group.groupCode)?.resolve()
      },
      onMemberListChange: (info: {
        sceneId: string
        ids: Array<{ uid: string, index: number }>
        infos: Map<string, MemberInfo>
        hasNext: boolean
      }) => {
        this.pendingMemberPages.get(info.sceneId)?.resolve({
          ids: info.ids,
          infos: info.infos,
          finish: !info.hasNext,
        })
      },
      onMemberInfoChange: (
        groupCode: string,
        _source: unknown,
        members: Map<string, MemberInfo>,
      ) => {
        if (!groupCode || !(members instanceof Map)) return
        for (const [uid, info] of members) {
          if (!info || (!info.uid && !uid)) continue
          const member = { ...info, uid: info.uid || uid }
          this.rememberSeenUser(mapMember(member).user)
          this.pendingMemberProfiles.get(`${groupCode}\u0000${member.uid}`)?.resolve(member)
        }
      },
      onGroupSingleScreenNotifies: (
        doubt: boolean,
        nextStartSeq: unknown,
        notifies?: unknown,
      ) => {
        if (requestListenerGeneration !== this.requestAttachmentGeneration || this.groupService !== groupService) return
        this.receiveGroupRequestPage(
          doubt,
          notifies === undefined ? nextStartSeq : { nextStartSeq, notifies },
        )
      },
      onGroupNotifiesUpdated: (doubt: boolean, value: unknown[] | { notifies?: unknown }) => {
        if (requestListenerGeneration !== this.requestAttachmentGeneration || this.groupService !== groupService) return
        this.consumeGroupRequests(doubt, value)
      },
        },
      ),
    )
    this.groupListenerId = groupService.addKernelGroupListener(groupListener)
    log('info', `native listener registered service=group id=${this.groupListenerId || '<empty>'}`)
    void this.requestGroupMsgMask()
    if (recentService.addKernelRecentContactListener) {
      const recentListener = markBridgeListener(
        makeListener(
          'NodeIKernelRecentContactListener', kernel.NodeIKernelRecentContactListener, {
        onRecentContactListChanged: (
              value: string[] | RecentContactInfo[] | {
          changedList: RecentContactInfo[]
        }, legacyChanged?: RecentContactInfo[],
            ) => {
          const sorted = Array.isArray(value) && typeof value[0] === 'string' ? (value as string[]) : undefined
          const changed = Array.isArray(value)
            ? typeof value[0] === 'string' ? (legacyChanged ?? []) : (value as RecentContactInfo[])
            : (value.changedList ?? legacyChanged ?? [])
          log('info', `recent contact update received: version=1 changed=${changed.length}`)
          this.consumeRecentContactList(sorted, changed, true)
          this.resolveRecentListUpdates()
        },
        onRecentContactListChangedVer2: (
              value: Array<{ sortedContactList?: string[], changedList?: RecentContactInfo[] }> | {
          changedRecentContactLists?: Array<{ sortedContactList?: string[], changedList?: RecentContactInfo[] }>
        },
            ) => {
          const lists = Array.isArray(value) ? value : (value.changedRecentContactLists ?? [])
          const changed = lists.flatMap((item) => item.changedList ?? [])
          log('info', `recent contact update received: version=2 lists=${lists.length} changed=${changed.length} messages=${changed.map((item) => `${item.chatType}:${item.peerUid}:${item.msgSeq ?? ''}:${item.msgId || '<none>'}`).join(',') || '<none>'}`)
          for (const list of lists) {
            this.consumeRecentContactList(list.sortedContactList, list.changedList ?? [], true)
          }
          this.resolveRecentListUpdates()
        },
      },
        ),
      )
      this.recentListenerId = recentService.addKernelRecentContactListener(recentListener)
      log('info', `native listener registered service=recent id=${this.recentListenerId || '<empty>'}`)
    }
      try {
        if (!this.registerAVSDKListener()) this.scheduleAVSDKListenerRegistration(2)
      } catch (error) {
      log(
        'error', 'initial AVSDK listener registration failed; scheduling retry',
        error,
      )
        this.scheduleAVSDKListenerRegistration(2)
    }
  }

  private registerAVSDKListener(): boolean {
    if (this.avsdkListenerId) return true
    const session = this.requireSession()
    const service = this.avsdkService ?? session.getAVSDKService?.()
    if (!service) return false
    this.avsdkService = service
    const listener = markBridgeListener(
      makeAVSDKListener(this.kernel!.NodeIAVSDKListener,
      (callback, args) => this.onAVSDKCallback(callback, args),
      ),
    )
    this.avsdkListenerId = service.addKernelAVSDKListener(listener)
    log('info', `native listener registered service=avsdk id=${this.avsdkListenerId || '<empty>'}`)
    return true
  }

  private scheduleAVSDKListenerRegistration(attempt = 1): void {
    if (this.avsdkListenerRetry || this.avsdkListenerId) return
    this.avsdkListenerRetry = setTimeout(() => {
      this.avsdkListenerRetry = undefined
      if (!this.session || this.avsdkListenerId) return
      try {
        if (!this.registerAVSDKListener()) {
          if (attempt >= 120) return
          this.scheduleAVSDKListenerRegistration(attempt + 1)
        }
      } catch (error) {
        if (attempt >= 120) {
          log('error', 'QQNT AVSDK listener did not become ready', error)
          return
        }
        this.scheduleAVSDKListenerRegistration(attempt + 1)
      }
    }, attempt === 1 ? 0 : 250)
  }

  private onAVSDKCallback(callback: string, args: unknown[]): void {
    if (callback === 'OnInviteActionToAVSDK') {
      if (!this.config || !this.callSignalSecret) return
    let result: AVSDKInviteParseResult
      try {
        result = parseAVSDKInvite(args, this.config, this.callSignalSecret)
      } catch {
        return
      }
      if (result.ok) {
        this.enqueueCallSignal({ kind: 'invite',
          generation: this.callSignalGeneration, invite: result.invite, })
      }
      return
    }
    if (callback === 'setActionFromAVSDK') {
      const payload = asUint8Array(args[1])
      if (payload) this.onObservedCallAction(payload)
      return
    }
    if (callback === 'onS2CActionToAVSDK' && hasDestroyReason(args[0])) { this.enqueueCallSignal({ kind: 'ended',
        generation: this.callSignalGeneration, })
    }
  }

  private hasCallSignalQueueCapacity(): boolean {
    return (
      [...this.pendingCallSignalKinds.values()].reduce(
        (total, count) => total + count,
        0,
      ) < CALL_SIGNAL_QUEUE_LIMIT
    )
  }

  private enqueueCallSignal(job: CallSignalJob): CallSignalEnqueueResult {
    if (job.kind === 'invite') {
      const queued = this.callSignalJobs.find((item): item is Extract<CallSignalJob, { kind: 'invite' }> => item.kind === 'invite')
      if (queued) return queued.invite.fingerprint === job.invite.fingerprint
        ? { outcome: 'coalesced' }
        : { outcome: 'concurrent' }
    }
    const pending = this.pendingCallSignalKinds.get(job.kind) ?? 0
    if (job.kind === 'accept' && pending) return { outcome: 'coalesced' }
    if ((job.kind === 'refuse' || job.kind === 'logout' || job.kind === 'ended') && pending) return { outcome: 'coalesced' }
    const nonterminal = (this.pendingCallSignalKinds.get('invite') ?? 0) + (this.pendingCallSignalKinds.get('accept') ?? 0)
    if ((job.kind === 'invite' || job.kind === 'accept') && nonterminal >= CALL_SIGNAL_NONTERMINAL_QUEUE_LIMIT) return { outcome: 'coalesced' }
    if (!this.hasCallSignalQueueCapacity()) return { outcome: 'coalesced' }
    this.callSignalJobs.push(job)
    this.pendingCallSignalKinds.set(job.kind, pending + 1)
    this.drainCallSignalQueue()
    return { outcome: 'enqueued' }
  }

  private drainCallSignalQueue(): void {
    if (this.callSignalQueueRunning) return
    const generation = this.callSignalGeneration
    this.callSignalQueueRunning = true
    queueMicrotask(
      () => void (async () => {
      while (generation === this.callSignalGeneration) {
        const job = this.callSignalJobs.shift()
        if (!job) break
        try {
          if (job.generation !== this.callSignalGeneration) continue
          if (job.kind === 'invite') await this.onCallInvite(job.invite, job.generation)
          else if (job.kind === 'ended') this.onCallEnded()
          else this.onCallAction(job.kind)
        } catch {
          log('error', 'QQ call signal observation failed')
        } finally {
          if (job.generation === this.callSignalGeneration) {
            const pending = this.pendingCallSignalKinds.get(job.kind) ?? 0
            if (pending <= 1) this.pendingCallSignalKinds.delete(job.kind)
            else this.pendingCallSignalKinds.set(job.kind, pending - 1)
          }
        }
      }
      if (generation !== this.callSignalGeneration) return
      this.callSignalQueueRunning = false
      if (this.callSignalJobs.length) this.drainCallSignalQueue()
        })(),
    )
  }

  private async onCallInvite(
    invite: ParsedAVSDKInvite,
    generation: number,
  ): Promise<void> {
    const session = this.session
    const config = this.config
    if (
      !session || !config || !this.isCurrentCallGeneration(generation, session, config)
    ) {
      return
    }
    const previous = this.callSignalState
    if (previous?.fingerprint === invite.fingerprint) {
      return
    }
    if (previous) {
      return
    }
    const conversation = await this.resolveCallConversation(invite.fromUid, invite.relationId, generation, session, config)
    if (!conversation) {
      return
    }
    let callId: string | undefined
    try {
      callId = this.createCallId(invite.fingerprintDigest)
    } catch {
      return
    }
    if (!this.isCurrentCallGeneration(generation, session, config)) {
      return
    }
    this.callSignalState = {
      callId, fingerprint: invite.fingerprint, conversation, media: invite.media, signal: 'incoming',
    }
    this.dispatchCallSignal('incoming')
  }

  private isCurrentCallGeneration(
    generation: number, session: KernelSession, config: InitSessionConfig,
  ): boolean {
    return ( generation === this.callSignalGeneration && this.session === session && this.config === config
    )
  }

  private async resolveCallConversation(
    fromUid: string,
    numericId: string,
    generation: number,
    session: KernelSession,
    config: InitSessionConfig,
  ): Promise<QQConversation | undefined> {
    let peerUid = fromUid
    if (!peerUid) {
      const relationBytes = callSignalStringBytes(numericId, CALL_SIGNAL_RELATION_ID_MAX_BYTES, 1)
      if (!relationBytes || !isASCIIDigits(relationBytes)) return undefined
      try {
        const converted = await retryTransientInvalidArgument(
          () => session.getUixConvertService().getUid(new Set([numericId])),
        )
        const resolved = converted.uidInfo.get(numericId)
        if (typeof resolved !== 'string' || !callSignalStringBytes(resolved, CALL_SIGNAL_FROM_UID_MAX_BYTES, 1)) return undefined
        const parsed = parseConversationId(conversationId(CHAT_C2C, resolved))
        if (parsed.chatType !== CHAT_C2C || parsed.peerUid !== resolved) return undefined
        peerUid = resolved
      } catch {
        return undefined
      }
    }
    if (!this.isCurrentCallGeneration(generation, session, config)) return undefined
    const known = [...this.contacts.values()].find((item) => item.chatType === CHAT_C2C && item.peerUid === peerUid)
    if (known) return this.mergeConversation(known)
    const buddy = this.users.get(peerUid)
    const created: QQConversation = {
      id: conversationId(CHAT_C2C, peerUid), kind: 'direct', title: buddy?.name ?? numericId,
      peerUid, peerUin: numericId, chatType: CHAT_C2C,
    }
    return this.mergeConversation(created)
  }

  private createCallId(fingerprintDigest: Buffer): string {
    if (!this.callSignalSecret || !this.callSignalProcessEpoch) throw new Error('call signal crypto unavailable')
    if (this.callSignalCounter === U64_MAX) {
      this.callSignalProcessEpoch = randomBytes(CALL_SIGNAL_PROCESS_EPOCH_BYTES)
      this.callSignalCounter = 0n
    }
    const counter = ++this.callSignalCounter
    return `qci1_${createHmac('sha256', this.callSignalSecret)
      .update(CALL_SIGNAL_ID_DOMAIN)
      .update(fingerprintDigest)
      .update(this.callSignalProcessEpoch)
      .update(u64be(counter))
      .digest('base64url')}`
  }

  private onCallAction(
    kind: Extract<CallSignalJob['kind'], 'accept' | 'refuse' | 'logout'>,
  ): void {
    const signal = kind === 'accept' ? 'accept-requested' : kind === 'refuse' ? 'refuse-requested' : 'logout-requested'
    const state = this.callSignalState
    if (!state)
      return
    const allowed = state.signal === 'incoming'
      ||
      (state.signal === 'accept-requested' && signal === 'logout-requested')
    if (!allowed)
      return
    state.signal = signal
    this.dispatchCallSignal(signal)
  }

  private onCallEnded(): void {
    const state = this.callSignalState
    if (!state)
      return
    state.signal = 'ended'
    this.dispatchCallSignal('ended')
    this.revokeCurrentCallMediaLeases()
    this.callSignalState = undefined
  }

  private onObservedCallAction(payload: Uint8Array): void {
    const kind = callSignalActionKind(payload)
    if (kind) this.enqueueCallSignal({ kind, generation: this.callSignalGeneration })
  }

  private revokeCurrentCallMediaLeases(): void {
    const callId = this.callSignalState?.callId
    if (!callId) return
    try {
      this.mediaGateway?.revokeCallLeases(callId)
    } catch {}
  }

  private dispatchCallSignal(signal: QQCallSignalEvent['signal']): void {
    const state = this.callSignalState
    if (!state) return
    if (
      (signal === 'incoming' || signal === 'accept-requested') && !this.acceptCallSignalEvent()
      )
      return
    this.dispatch({
      type: 'call-signal', version: 1, signal, media: state.media,
      callId: state.callId, conversation: state.conversation, timestamp: Math.floor(Date.now() / 1_000),
    })
  }

  private scheduleListenerRegistration(attempt = 1): void {
    this.listenerRetry = setTimeout(() => {
      this.listenerRetry = undefined
      if (!this.session || this.listenerId) return
      try {
        this.registerListeners()
        log('info', 'QQNT kernel listeners registered')
        void this.initializePlatformData()
      } catch (error) {
        if (attempt >= 120) {
          log('error', 'QQNT kernel services did not become ready', error)
          return
        }
        this.scheduleListenerRegistration(attempt + 1)
      }
    }, attempt === 1 ? 0 : 250)
  }

  private waitForRecentListUpdate(timeoutMs: number): { promise: Promise<void>, cancel: () => void } {
    if (!this.recentListenerId) return { promise: Promise.resolve(), cancel() {} }
    let finish!: () => void
    const promise = new Promise<void>((resolve) => { finish = resolve })
    const timer = setTimeout(finish, timeoutMs)
    const waiter = () => {
      clearTimeout(timer)
      this.pendingRecentListUpdates.delete(waiter)
      finish()
    }
    this.pendingRecentListUpdates.add(waiter)
    return { promise, cancel: waiter }
  }

  private resolveRecentListUpdates(): void {
    for (const resolve of [...this.pendingRecentListUpdates]) resolve()
  }

  private waitForRequestUpdate(source: string, timeoutMs: number): { promise: Promise<RequestUpdate | undefined>, cancel: () => void } {
    let finish!: (update: RequestUpdate | undefined) => void
    const promise = new Promise<RequestUpdate | undefined>((resolve) => { finish = resolve })
    const waiters = this.pendingRequestUpdates.get(source) ?? new Set<(update: RequestUpdate) => void>()
    this.pendingRequestUpdates.set(source, waiters)
    const timer = setTimeout(() => finish(undefined), timeoutMs)
    const waiter = (update: RequestUpdate) => {
      clearTimeout(timer)
      waiters.delete(waiter)
      if (!waiters.size) this.pendingRequestUpdates.delete(source)
      finish(update)
    }
    waiters.add(waiter)
    return { promise, cancel: () => waiter({}) }
  }

  private resolveRequestUpdates(source?: string, update: RequestUpdate = {}): void {
    if (source !== undefined) {
      for (const resolve of [...(this.pendingRequestUpdates.get(source) ?? [])]) resolve(update)
      return
    }
    for (const waiters of this.pendingRequestUpdates.values()) {
      for (const resolve of [...waiters]) resolve(update)
    }
  }

  private async refreshRequests(kind?: QQRequestKind): Promise<void> {
    const loads: Promise<void>[] = []
    if ((kind === undefined || kind === 'friend') &&
      (this.buddyService?.getBuddyReq || this.buddyService?.getDoubtBuddyReq)) {
      loads.push(this.refreshFriendRequests())
    }
    if ((kind === undefined || kind === 'group-join') && this.groupService?.getSingleScreenNotifies) {
      loads.push(this.refreshGroupRequests())
    }
    if (!loads.length) throw new QQRequestApiUnavailableError()
    await Promise.all(loads)
  }

  private refreshFriendRequests(): Promise<void> {
    if (this.friendRequestSnapshotLoaded) return Promise.resolve()
    if (this.friendRequestRefresh) return this.friendRequestRefresh
    const generation = this.requestRefreshGeneration
    const task = this.requestBuddyRequests(generation).then(() => {
      if (generation === this.requestRefreshGeneration) this.friendRequestSnapshotLoaded = true
    })
    this.friendRequestRefresh = task
    void task.then(
      () => { if (this.friendRequestRefresh === task) this.friendRequestRefresh = undefined },
      () => { if (this.friendRequestRefresh === task) this.friendRequestRefresh = undefined },
    )
    return task
  }

  private refreshGroupRequests(): Promise<void> {
    if (this.groupRequestSnapshotLoaded) return Promise.resolve()
    if (this.groupRequestRefresh) return this.groupRequestRefresh
    this.consumedGroupRequestPages.clear()
    const generation = this.requestRefreshGeneration
    const task = this.requestGroupRequests(generation).then(() => {
      if (generation === this.requestRefreshGeneration) this.groupRequestSnapshotLoaded = true
    })
    this.groupRequestRefresh = task
    void task.then(
      () => { if (this.groupRequestRefresh === task) this.groupRequestRefresh = undefined },
      () => { if (this.groupRequestRefresh === task) this.groupRequestRefresh = undefined },
    )
    return task
  }

  private async requestBuddyRequests(generation: number): Promise<void> {
    const service = this.buddyService
    if (!service) throw new QQRequestApiUnavailableError()
    const requests: Promise<void>[] = []
    if (service.getBuddyReq) requests.push(this.requestNormalBuddyRequests(service, generation))
    if (service.getDoubtBuddyReq) requests.push(this.requestDoubtBuddyRequests(service, generation))
    if (!requests.length) throw new QQRequestApiUnavailableError()
    await Promise.all(requests)
  }

  private async requestNormalBuddyRequests(service: NonNullable<QQKernelBridge['buddyService']>, generation: number): Promise<void> {
    const method = service.getBuddyReq
    if (!method) throw new QQRequestApiUnavailableError()
    const update = this.waitForRequestUpdate('buddy', 1_500)
    try {
      log('info', 'native API start name=getBuddyReq')
      const result = await withTimeout(method.call(service), 1_500, 'getBuddyReq timed out')
      assertNativeRequestSuccess('getBuddyReq', result)
      log('info', `native API complete name=getBuddyReq payload=${summarizeNativeResult(result)}`)
      if (generation !== this.requestRefreshGeneration) return
      const refreshed = this.consumeBuddyRequests(result) || await update.promise
      if (!refreshed) throw new Error('getBuddyReq listener timed out')
    } finally {
      update.cancel()
    }
  }

  private async requestDoubtBuddyRequests(service: NonNullable<QQKernelBridge['buddyService']>, generation: number): Promise<void> {
    const method = service.getDoubtBuddyReq
    if (!method) throw new QQRequestApiUnavailableError()
    const reqId = randomUUID()
    const update = this.waitForRequestUpdate(`doubt:${reqId}`, 1_500)
    this.activeDoubtRequestIds.add(reqId)
    try {
      log('info', `native API start name=getDoubtBuddyReq reqId=${reqId} count=${REQUEST_PAGE_LIMIT}`)
      const result = await withTimeout(
        method.call(service, reqId, REQUEST_PAGE_LIMIT, ''),
        1_500,
        'getDoubtBuddyReq timed out',
      )
      assertNativeRequestSuccess('getDoubtBuddyReq', result)
      log('info', `native API complete name=getDoubtBuddyReq payload=${summarizeNativeResult(result)}`)
      if (generation !== this.requestRefreshGeneration) return
      const refreshed = this.consumeDoubtBuddyRequests(result, reqId) || await update.promise
      if (!refreshed) throw new Error('getDoubtBuddyReq listener timed out')
    } finally {
      this.activeDoubtRequestIds.delete(reqId)
      update.cancel()
    }
  }

  private async requestGroupRequests(generation: number): Promise<void> {
    const service = this.groupService
    const method = service?.getSingleScreenNotifies
    if (!service || !method) throw new QQRequestApiUnavailableError()
    for (const doubt of [false, true]) {
      let startSeq = ''
      const seen = new Set<string>()
      while (true) {
        if (seen.has(startSeq) || seen.size >= 100) {
          throw new QQRequestRefreshError(
            new Error(`group request pagination loop or limit reached doubt=${doubt} startSeq=${JSON.stringify(startSeq)}`),
          )
        }
        seen.add(startSeq)
        const active = { startSeq, token: ++this.groupRequestPageToken }
        this.activeGroupRequestPages.set(doubt, active)
        const update = this.waitForRequestUpdate(`group:${doubt}:${active.token}`, 1_500)
        let page: RequestUpdate | undefined
        try {
          log('info', `native API start name=getSingleScreenNotifies doubt=${doubt} startSeq=${JSON.stringify(startSeq)} count=${REQUEST_PAGE_LIMIT}`)
          const result = await withTimeout(
            method.call(service, doubt, startSeq, REQUEST_PAGE_LIMIT),
            1_500,
            'getSingleScreenNotifies timed out',
          )
          assertNativeRequestSuccess('getSingleScreenNotifies', result)
          log('info', `native API complete name=getSingleScreenNotifies payload=${summarizeNativeResult(result)}`)
          if (generation !== this.requestRefreshGeneration) return
          page = this.consumeGroupRequests(doubt, result)
          if (page) this.markGroupRequestPageConsumed(doubt, result)
          else page = await update.promise
          if (!page) throw new Error('getSingleScreenNotifies listener timed out')
        } finally {
          update.cancel()
          if (this.activeGroupRequestPages.get(doubt)?.token === active.token) {
            this.activeGroupRequestPages.delete(doubt)
          }
        }
        if (generation !== this.requestRefreshGeneration) return
        const nextStartSeq = page?.nextStartSeq
        if (!nextStartSeq || nextStartSeq === '0') break
        if (seen.has(nextStartSeq) || seen.size >= 100) {
          throw new QQRequestRefreshError(
            new Error(`group request pagination continuation is invalid doubt=${doubt} nextStartSeq=${JSON.stringify(nextStartSeq)}`),
          )
        }
        startSeq = nextStartSeq
      }
    }
  }

  private consumeBuddyRequests(value: unknown): boolean {
    const requests = Array.isArray(value)
      ? value
      : value && typeof value === 'object' && Array.isArray((value as { buddyReqs?: unknown }).buddyReqs)
        ? (value as { buddyReqs: unknown[] }).buddyReqs
        : undefined
    if (!requests) return false
    const pending = new Set<string>()
    for (const value of requests) {
      if (!value || typeof value !== 'object') continue
      const raw = value as BuddyRequest
      if (!isNativeRequestId(raw.friendUid) || !isNativeRequestId(raw.reqTime)) continue
      const id = opaqueRequestId('friend', raw.friendUid, raw.reqTime)
      if (raw.isInitiator === false && raw.isDecide === false) {
        pending.add(id)
        const request: QQRequest = {
          id, kind: 'friend', status: 'pending',
          requester: { id: raw.friendUid, ...(nonEmptyString(raw.friendNick) ? { name: raw.friendNick } : {}) },
          ...(nonEmptyString(raw.extWords) ? { message: raw.extWords } : {}),
          timestamp: raw.reqTime,
        }
        this.cachePendingRequest({ kind: 'friend', source: 'normal', request, raw: { friendUid: raw.friendUid, reqTime: raw.reqTime } })
      } else if (raw.isInitiator === false && raw.isDecide === true && typeof raw.isAgreed === 'boolean') {
        this.updateNativeRequestStatus(id, raw.isAgreed ? 'accepted' : 'rejected')
      } else {
        this.removePendingRequest(id)
      }
    }
    for (const [id, cached] of this.requests) {
      if (cached.kind === 'friend' && cached.source !== 'doubt' &&
        cached.request.status === 'pending' && !pending.has(id)) {
        this.requests.delete(id)
      }
    }
    return true
  }

  private consumeDoubtBuddyRequests(value: unknown, reqId: string): boolean {
    if (!value || typeof value !== 'object') return false
    const payload = value as DoubtBuddyReqChange
    if (payload.reqId !== undefined && payload.reqId !== reqId) return false
    if (!Array.isArray(payload.doubtList)) return false
    const pending = new Set<string>()
    for (const value of payload.doubtList) {
      if (!value || typeof value !== 'object') continue
      const raw = value as DoubtBuddyRequest
      if (!isNativeRequestId(raw.uid) || !isNativeRequestId(raw.reqTime)) continue
      const id = opaqueRequestId('friend', 'doubt', raw.uid, raw.reqTime)
      pending.add(id)
      const request: QQRequest = {
        id, kind: 'friend', status: 'pending', source: 'doubt',
        requester: { id: raw.uid, ...(nonEmptyString(raw.nick) ? { name: raw.nick } : {}) },
        ...(nonEmptyString(raw.msg) ? { message: raw.msg } : {}),
        ...(nonEmptyString(raw.reason) ? { reason: raw.reason } : {}),
        timestamp: raw.reqTime,
      }
      this.cachePendingRequest({ kind: 'friend', source: 'doubt', request, raw: { uid: raw.uid, reqTime: raw.reqTime } })
    }
    for (const [id, cached] of this.requests) {
      if (cached.kind === 'friend' && cached.source === 'doubt' &&
        cached.request.status === 'pending' && !pending.has(id)) {
        this.requests.delete(id)
      }
    }
    return true
  }

  private receiveGroupRequestPage(doubt: boolean, value: unknown): void {
    const active = this.activeGroupRequestPages.get(doubt)
    const fingerprint = groupRequestPageFingerprint(doubt, value)
    if (active && fingerprint && this.consumedGroupRequestPages.has(fingerprint)) return
    const update = this.consumeGroupRequests(doubt, value)
    if (!update || !active || !fingerprint) return
    this.consumedGroupRequestPages.add(fingerprint)
    this.resolveRequestUpdates(`group:${doubt}:${active.token}`, update)
  }

  private markGroupRequestPageConsumed(doubt: boolean, value: unknown): void {
    const fingerprint = groupRequestPageFingerprint(doubt, value)
    if (fingerprint) this.consumedGroupRequestPages.add(fingerprint)
  }

  private consumeGroupRequests(doubt: boolean, value: unknown): RequestUpdate | undefined {
    const payload = Array.isArray(value) ? { notifies: value } : value
    if (!payload || typeof payload !== 'object') return undefined
    const { notifies, nextStartSeq } = payload as { notifies?: unknown, nextStartSeq?: unknown }
    if (!Array.isArray(notifies)) return undefined
    const update = isNativeRequestId(nextStartSeq) ? { nextStartSeq: String(nextStartSeq) } : {}
    for (const value of notifies) {
      if (!value || typeof value !== 'object') continue
      const raw = value as GroupNotify
      if (!isNativeRequestId(raw.seq) || raw.type !== 7) continue
      const id = opaqueRequestId('group-join', doubt, raw.seq)
      // 群通知 status：1 未处理，2 已同意，3 已拒绝；type 7 为加群申请。
      if (raw.status === 2 || raw.status === 3) {
        this.updateNativeRequestStatus(id, raw.status === 2 ? 'accepted' : 'rejected')
        continue
      }
      const groupCode = raw.group?.groupCode
      const requester = raw.user1?.uid
      if (raw.status !== 1 || !nonEmptyString(groupCode) || !nonEmptyString(requester)) {
        this.removePendingRequest(id)
        continue
      }
      const request: QQRequest = {
        id, kind: 'group-join', status: 'pending',
        requester: {
          id: requester,
          ...(nonEmptyString(raw.user1?.nickName) ? { name: raw.user1.nickName } : {}),
          ...(this.userLevels.get(requester) ? { level: this.userLevels.get(requester) } : {}),
          ...(this.userQqNumbers.get(requester) ? { uin: this.userQqNumbers.get(requester) } : {}),
        },
        group: { id: groupCode, ...(nonEmptyString(raw.group?.groupName) ? { name: raw.group.groupName } : {}) },
        ...(nonEmptyString(raw.postscript) ? { message: raw.postscript } : {}),
        ...(raw.actionTime === undefined ? {} : { timestamp: raw.actionTime }),
      }
      this.cachePendingRequest({
        kind: 'group-join', request, doubt,
        raw: {
          seq: raw.seq,
          type: raw.type,
          groupCode,
          postscript: nonEmptyString(raw.postscript) ? raw.postscript : ' ',
        },
      })
      void this.fetchRequesterLevel(requester)
    }
    return update
  }

  private updateNativeRequestStatus(id: string, status: Extract<QQRequestStatus, 'accepted' | 'rejected'>): void {
    const cached = this.requests.get(id)
    if (!cached || cached.request.status !== 'pending') return
    cached.request = { ...cached.request, status }
    this.dispatch({ type: 'request', request: cached.request })
  }

  private removePendingRequest(id: string): void {
    const cached = this.requests.get(id)
    if (cached?.request.status === 'pending') this.requests.delete(id)
  }

  private cachePendingRequest(next: CachedRequest): void {
    const previous = this.requests.get(next.request.id)
    if (previous?.request.status !== undefined && previous.request.status !== 'pending') return
    this.requests.set(next.request.id, next)
    if (!previous || JSON.stringify(previous.request) !== JSON.stringify(next.request)) {
      this.dispatch({ type: 'request', request: next.request })
    }
  }

  private consumeRecentContactList(
    sortedContactList: string[] | undefined,
    changedList: RecentContactInfo[],
    emitRead = false,
    visited = new Set<object>(),
  ): void {
    for (const item of changedList) {
      if (!item || typeof item !== 'object' || visited.has(item)) continue
      visited.add(item)
      // 群助手（chatType 7）等容器节点把实际会话变更挂在 `nestedChangedList` 中，跳过容器前先递归展开。
      if (Array.isArray(item.nestedChangedList) && item.nestedChangedList.length) {
        this.consumeRecentContactList(undefined, item.nestedChangedList, emitRead, visited)
      }
      this.upsertRecent(item, emitRead)
      if (!isMessageChatType(item.chatType)) continue
      const id = conversationId(item.chatType, item.peerUid)
      if (item.contactId) this.recentContactIds.set(item.contactId, id)
      if (item.id) this.recentContactIds.set(item.id, id)
    }
    if (!sortedContactList?.length) return
    const ordered = sortedContactList.flatMap((contactId) => {
      const id = this.recentContactIds.get(contactId)
      return id ? [id] : []
    })
    if (ordered.length) this.recentContactOrder = [...new Set(ordered)]
  }

  private async requestBuddyList(): Promise<void> {
    const buddyService = this.requireBuddyService()
    const method = buddyService.getBuddyList.bind(buddyService)
    let result: unknown
    log('info', 'native API start name=getBuddyList force=true')
    try {
      result = await method(true)
    } catch (firstError) {
      try {
        result = await (method as unknown as (params: { force_update: boolean }) => Promise<unknown>)({
          force_update: true,
        })
      } catch {
        throw firstError
      }
    }
    log('info', `native API complete name=getBuddyList payload=${summarizeNativeResult(result)}`)
    this.consumeBuddyPayload(result)
  }

  private async initializePlatformData(): Promise<void> {
    void this.ensureReactionCatalog()
    void this.loadRobotUinRanges()
    if (this.config?.selfUid) {
      await this.ensureUserProfiles([this.config.selfUid]).catch((error) =>
        log('error', 'initial self profile refresh failed', error))
    }
    await this.refreshContacts().catch((error) => log('error', 'initial contact refresh failed', error))
    await this.refreshRequests().catch((error) => {
      if (!(error instanceof QQRequestApiUnavailableError)) log('error', 'initial request refresh failed', error)
    })
  }

  private async loadRobotUinRanges(): Promise<void> {
    const service = this.session?.getRobotService?.()
    if (!service?.getRobotUinRange) {
      log('info', 'native API unavailable name=getRobotUinRange')
      return
    }
    try {
      log('info', 'native API start name=getRobotUinRange')
      const result = await service.getRobotUinRange({ justFetchMsgConfig: '1', type: 1, version: 0, aioKeywordVersion: 0 })
      log('info', `native API complete name=getRobotUinRange raw=${debugJson(result)}`)
      this.robotUinRanges = parseRobotUinRanges(result?.response?.robotUinRanges)
      log('info', `robot UIN ranges loaded count=${this.robotUinRanges.length} ranges=${this.robotUinRanges.map((range) => `${range.min}-${range.max}`).join(',')}`)
    } catch (error) {
      log('error', 'native API failed name=getRobotUinRange', error)
    }
  }

  private robotField(uid: string, uin: string | undefined): { bot?: true } {
    return this.robotFlag(uid, uin) ? { bot: true } : {}
  }

  private robotFlag(uid: string | undefined, uin: string | undefined): true | undefined {
    if (uid && this.robotUids.has(uid)) return true
    if (!uin || !/^\d+$/.test(uin)) return undefined
    const value = BigInt(uin)
    return this.robotUinRanges.some((range) => value >= range.min && value <= range.max) ? true : undefined
  }

  /** 入群申请到达时拉取申请人 QQ 等级；结果经 onUserDetailInfoChanged 回调写入并重发 request 事件。 */
  private async fetchRequesterLevel(uid: string): Promise<void> {
    if (this.userLevels.has(uid)) return this.applyRequesterLevel(uid)
    const service = this.profileService
    const method = service?.fetchUserDetailInfo
    if (!service || typeof method !== 'function') return
    if (!this.pendingUserLevels.has(uid)) {
      const pending = deferred<void>()
      this.pendingUserLevels.set(uid, pending)
      try {
        log('info', `native API start name=fetchUserDetailInfo user=${uid}`)
        const result = await method.call(service, 'BuddyProfileStore', [uid], 1, [0])
        log('info', `native API complete name=fetchUserDetailInfo result=${result.result} err=${JSON.stringify(result.errMsg)} user=${uid}`)
        if (result.result !== 0) pending.reject(new Error(`fetchUserDetailInfo: ${result.errMsg} (${result.result})`))
        else await withTimeout(pending.promise, this.userResolveTimeoutMs, 'QQ user level request timed out')
      } catch (error) {
        log('warn', `fetchUserDetailInfo failed user=${uid}`, error)
      } finally {
        this.pendingUserLevels.delete(uid)
      }
    } else {
      await this.pendingUserLevels.get(uid)!.promise.catch(() => {})
    }
    this.applyRequesterLevel(uid)
  }

  private applyRequesterLevel(uid: string): void {
    const level = this.userLevels.get(uid)
    const uin = this.userQqNumbers.get(uid)
    if (!level && !uin) return
    for (const cached of this.requests.values()) {
      if (cached.kind !== 'group-join' || cached.request.status !== 'pending') continue
      if (cached.request.requester.id !== uid) continue
      const { level: previousLevel, uin: previousUin, ...requester } = cached.request.requester
      if (previousLevel === level && previousUin === uin) continue
      cached.request = {
        ...cached.request,
        requester: { ...requester, ...(level ? { level } : {}), ...(uin ? { uin } : {}) },
      }
      this.dispatch({ type: 'request', request: cached.request })
    }
  }

  private async ensureUserProfiles(uids: string[]): Promise<void> {
    const service = this.profileService
    if (!service) return
    const unique = [...new Set(uids.filter((uid) => uid && !/^\d+$/.test(uid)))]
    if (!unique.length) return
    const created: string[] = []
    for (const uid of unique) {
      if (this.pendingUserProfiles.has(uid)) continue
      this.pendingUserProfiles.set(uid, deferred<void>())
      created.push(uid)
    }
    const waits = unique.flatMap((uid) => {
      const pending = this.pendingUserProfiles.get(uid)
      return pending ? [pending.promise] : []
    })
    try {
      if (created.length) {
        log('info', `native API start name=getUserSimpleInfo force=false users=${created.join(',')}`)
        const result = await service.getUserSimpleInfo(false, created)
        log('info', `native API complete name=getUserSimpleInfo result=${result.result} err=${JSON.stringify(result.errMsg)} users=${created.join(',')}`)
        if (result.result !== 0) {
          const error = new Error(`getUserSimpleInfo: ${result.errMsg} (${result.result})`)
          for (const uid of created) this.pendingUserProfiles.get(uid)?.reject(error)
        } else if (service.getCoreAndBaseInfo) {
          log('info', `native API start name=getCoreAndBaseInfo users=${created.join(',')}`)
          try {
            const profiles = await withTimeout(
              service.getCoreAndBaseInfo('nodeStore', created),
              this.userResolveTimeoutMs,
              'QQ core/base profile request timed out',
            )
            for (const [uid, profile] of profiles) {
              this.upsertProfile({
                uid: profile.uid || uid,
                uin: profile.uin || '',
                nick: profile.coreInfo?.nick || '',
                remark: '',
                avatarUrl: profile.coreInfo?.avatarUrl || '',
                coreInfo: profile.coreInfo,
                baseInfo: profile.baseInfo,
              })
            }
            log('info', `native API complete name=getCoreAndBaseInfo users=${profiles.size}`)
          } catch (error) {
            log('error', `getCoreAndBaseInfo failed users=${created.join(',')}; using simple profile`, error)
          }
        }
      }
      await withTimeout(Promise.all(waits).then(() => undefined), 1_500, 'QQ user profile listener timed out')
    } finally {
      for (const uid of created) this.pendingUserProfiles.delete(uid)
    }
  }

  private async ensureReactionCatalog(): Promise<void> {
    for (let attempt = 0; this.session && !this.reactionDefinitions.length; attempt++) {
      try {
        await withTimeout(this.loadReactionCatalogOnce(), 5_000, 'QQ reaction catalog request timed out')
        if (this.reactionDefinitions.length) return
      } catch (error) {
        if (attempt % 6 === 0) log('error', 'reaction catalog load failed; retrying', error)
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
  }

  /** 合并并发的回应目录加载请求，超时后清除 Promise 以便下次重试。 */
  private async loadReactionCatalogOnce(): Promise<void> {
    if (this.reactionDefinitions.length) return
    if (this.reactionCatalogPromise) return this.reactionCatalogPromise
    const pending = this.loadReactionCatalog()
    pending.catch(() => undefined)
    const attempt = withTimeout(
      pending, this.reactionCatalogLoadTimeoutMs, 'QQ reaction catalog request timed out',
    )
    this.reactionCatalogPromise = attempt
    try {
      await attempt
    } finally {
      if (this.reactionCatalogPromise === attempt) this.reactionCatalogPromise = undefined
    }
  }

  private async requestGroupMsgMask(): Promise<boolean> {
    if (this.groupMsgMasksLoaded) return true
    if (this.groupMsgMaskRequest) return this.groupMsgMaskRequest
    const request = this.requestGroupMsgMaskOnce()
    this.groupMsgMaskRequest = request
    try {
      return await request
    } finally {
      if (this.groupMsgMaskRequest === request) this.groupMsgMaskRequest = undefined
    }
  }

  private async requestGroupMsgMaskOnce(): Promise<boolean> {
    const groupService = this.requireGroupService()
    const method = groupService.getGroupMsgMask
    if (!method) return false
    for (let attempt = 1; attempt <= 2; attempt++) {
      const update = this.waitForGroupMsgMaskUpdate(1_000)
      try {
        log('info', `native API start name=getGroupMsgMask attempt=${attempt}`)
        const result = await method.call(groupService)
        log('info', `native API complete name=getGroupMsgMask attempt=${attempt} result=${result.result} hasError=${result.result !== 0}`)
        if (result.result === 0) {
          await update.promise
          if (this.groupMsgMasksLoaded) return true
        } else {
          log('warn', `getGroupMsgMask did not refresh masks: attempt=${attempt} result=${result.result}`)
        }
      } catch (error) {
        log('error', `group message mask refresh failed attempt=${attempt}`, error)
      } finally {
        update.cancel()
      }
      if (attempt < 2) log('info', 'retrying group message mask refresh')
    }
    return false
  }

  private waitForGroupMsgMaskUpdate(timeoutMs: number): { promise: Promise<void>, cancel: () => void } {
    if (this.groupMsgMasksLoaded) return { promise: Promise.resolve(), cancel() {} }
    let finish!: () => void
    const promise = new Promise<void>((resolve) => { finish = resolve })
    const timer = setTimeout(finish, timeoutMs)
    const waiter = () => {
      clearTimeout(timer)
      this.pendingGroupMsgMaskUpdates.delete(waiter)
      finish()
    }
    this.pendingGroupMsgMaskUpdates.add(waiter)
    return { promise, cancel: waiter }
  }

  private resolveGroupMsgMaskUpdates(): void {
    for (const resolve of [...this.pendingGroupMsgMaskUpdates]) resolve()
  }

  private async requestGroupList(): Promise<void> {
    const groupService = this.requireGroupService()
    const method = groupService.getGroupList.bind(groupService)
    log('info', 'native API start name=getGroupList force=false')
    try {
      const result = await method(false)
      log('info', `native API complete name=getGroupList payload=${summarizeNativeResult(result)}`)
    } catch (firstError) {
      try {
        const result = await (method as unknown as (params: { forceFetch: boolean }) => Promise<unknown>)({
          forceFetch: false,
        })
        log('info', `native API complete name=getGroupList form=object payload=${summarizeNativeResult(result)}`)
      } catch {
        throw firstError
      }
    }
  }

  private async ensureGroupProfile(groupCode: string): Promise<void> {
    const known = this.groups.get(groupCode)
    if (known && !isFallbackTitle(known.name, groupCode) && known.selfRole) return
    const existing = this.pendingGroupProfiles.get(groupCode)
    if (existing) return withTimeout(existing.promise, 2_000, `QQ group profile request timed out: ${groupCode}`)
    const lastAttempt = this.groupProfileAttempts.get(groupCode) ?? 0
    if (Date.now() - lastAttempt < 30_000) return
    const method = this.requireGroupService().getGroupDetailInfo
    if (!method) return
    this.groupProfileAttempts.set(groupCode, Date.now())
    const pending = deferred<void>()
    this.pendingGroupProfiles.set(groupCode, pending)
    log('info', `native API start name=getGroupDetailInfo group=${groupCode} source=5`)
    try {
      const result = await method.call(this.requireGroupService(), groupCode, 5)
      log('info', `native API complete name=getGroupDetailInfo group=${groupCode} result=${result.result} err=${JSON.stringify(result.errMsg)}`)
      if (result.result !== 0) throw new Error(`getGroupDetailInfo: ${result.errMsg} (${result.result})`)
      await withTimeout(pending.promise, 1_000, `QQ group detail listener timed out: ${groupCode}`)
    } finally {
      if (this.pendingGroupProfiles.get(groupCode) === pending) this.pendingGroupProfiles.delete(groupCode)
    }
  }

  private consumeBuddyPayload(value: unknown): void {
    if (!value || typeof value !== 'object') return
    const object = value as {
      data?: unknown
      categories?: unknown
      buddyList?: unknown
    }
    const candidate = object.data ?? object.categories
    if (Array.isArray(candidate)) {
      const categories = candidate.flatMap((category): NativeFriendGroup[] => {
        if (!category || typeof category !== 'object') return []
        const record = category as Partial<NativeFriendGroup>
        return Array.isArray(record.buddyList) ? [{
          categoryId: record.categoryId,
          categroyName: record.categroyName,
          categoryName: record.categoryName,
          buddyList: record.buddyList,
        }] : []
      })
      this.replaceBuddySnapshot(categories)
    } else if (Array.isArray(object.buddyList)) {
      this.replaceBuddySnapshot([{ buddyList: object.buddyList as ProfileSimpleInfo[] }])
    }
  }

  private async onMessages(
    records: MsgRecord[],
    source: 'onRecvMsg' | 'onAddSendMsg' | 'onMsgInfoListUpdate',
  ): Promise<void> {
    const verboseUpdateLog = source !== 'onMsgInfoListUpdate'
      || process.env.QQNT_BRIDGE_LOG_MSG_INFO_UPDATES === '1'
    if (verboseUpdateLog) {
      log('info', `native message batch source=${source} count=${records.length}`)
    }
    await this.resolveReplyTargets(records)
    await this.resolveGrayTipUsers(records)
    await Promise.all(records.map((record) => this.enrichGroupMessageSender(record)))
    for (const record of records) {
      if (!isMessageChatType(record.chatType)) continue
      if (!hasUsableMessagePeer(record)) {
        log(
          'warn',
          `native message ignored source=${source} reason=invalid-peer id=${record.msgId} seq=${record.msgSeq ?? ''} peer=${JSON.stringify(record.peerUid)} chatType=${record.chatType} elements=${record.elements?.length ?? 0}`,
        )
        continue
      }
      this.rememberRecordSender(record)
      const outgoing = record.senderUid === this.config?.selfUid || SEND_FROM_SELF.has(record.sendType)
      const eventLogLine = `native message event source=${source} id=${record.msgId} seq=${record.msgSeq ?? ''} peer=${record.peerUid} chatType=${record.chatType} outgoing=${outgoing} status=${record.sendStatus} elements=${record.elements?.length ?? 0} reactions=${record.emojiLikesList?.length ?? 0}`
      let eventLogged = false
      const logMessageEvent = () => {
        if (eventLogged) return
        eventLogged = true
        log('info', eventLogLine)
      }
      if (verboseUpdateLog) logMessageEvent()
      if (isRecalledRecord(record)) {
        logMessageEvent()
        this.onDelete(record.chatType, record.peerUid, [record.msgId])
        continue
      }
      const pending = this.pendingMessages.get(record.msgId)
      if (record.sendStatus >= 1) this.pendingAcceptances.get(record.msgId)?.resolve()
      if (pending && record.sendStatus === 0) {
        logMessageEvent()
        this.pendingMessages.delete(record.msgId)
        this.rememberClaimedSendMessage(record.msgId)
        pending.reject(new Error(`QQ send failed: ${record.msgId}`))
      } else if (pending
        && record.sendStatus >= (this.pendingMinimumStatuses.get(record.msgId) ?? 1)
        && record.msgId !== '0') {
        logMessageEvent()
        this.pendingMessages.delete(record.msgId)
        this.rememberClaimedSendMessage(record.msgId)
        pending.resolve(record)
      } else if (record.msgId !== '0') {
        const id = conversationId(record.chatType, record.peerUid)
        const findPendingIndex = (): number => {
          let idx = this.pendingUnassigned.findIndex((item) => item.assignedMessageId === record.msgId)
          const canClaimUnassigned = !isGrayTipRecord(record) && !this.claimedSendMessageIds.has(record.msgId)
          if (idx < 0 && canClaimUnassigned && outgoing && record.sendStatus >= 2 && record.msgSeq && record.msgSeq !== '0') {
            idx = this.pendingUnassigned.findIndex((item) =>
              !item.assignedMessageId
              && item.conversationId === id
              && item.expectedSequence === record.msgSeq
              && matchesPendingMedia(record, item))
          }
          if (idx < 0 && canClaimUnassigned && outgoing) idx = this.pendingUnassigned.findIndex((item) =>
            !item.assignedMessageId
            && item.conversationId === id
            && Number(record.msgTime) >= item.startedAt - 2
            && matchesPendingSequence(record, item)
            && matchesPendingText(record, item)
            && matchesPendingMedia(record, item))
          // 图片和表情在首次 `onAddSendMsg` 时可能尚未包含媒体元素，按会话顺序认领最早的待确认发送。
          if (idx < 0 && canClaimUnassigned && outgoing && source === 'onAddSendMsg' && record.sendStatus >= 1) {
            idx = this.pendingUnassigned.findIndex((item) =>
              !item.assignedMessageId
              && item.conversationId === id
              && matchesPendingSequence(record, item))
          }
          // 发送失败回调可能不含媒体元素，同样关联到同会话最早的待确认请求以立即报错返回。
          if (idx < 0 && canClaimUnassigned && outgoing && record.sendStatus === 0) {
            idx = this.pendingUnassigned.findIndex((item) =>
              !item.assignedMessageId
              && item.conversationId === id
              && matchesPendingSequence(record, item))
          }
          return idx
        }
        let index = findPendingIndex()
        // `onRecvMsg` 广播可能早于 `MessageSvc.PbSendMsg` 回包到达；
        // 若 QQ 侧规范化或改写了文本导致内容先行匹配失败，先短暂等待同会话在途发送拿回 `expectedSequence`
        // 再按 seq 精确认领，避免在附加 `originRequestId` 前就把本人回显提前推给上游。
        if (index < 0 && !isGrayTipRecord(record) && !this.claimedSendMessageIds.has(record.msgId)
          && outgoing && record.sendStatus >= 2 && record.msgSeq && record.msgSeq !== '0') {
          const remaining = new Set(this.pendingUnassigned.filter((item) =>
            !item.assignedMessageId
            && !item.expectedSequence
            && item.sequenceReady
            && item.conversationId === id
            && matchesPendingMedia(record, item)))
          const deadline = Date.now() + 1_500
          while (index < 0 && remaining.size > 0) {
            const waitMs = deadline - Date.now()
            if (waitMs <= 0) break
            const settled = await withTimeout(
              Promise.race([...remaining].map((item) => item.sequenceReady!.promise.then(() => item))),
              waitMs,
              'wait for pending send sequence',
            ).catch(() => undefined)
            if (!settled) break
            remaining.delete(settled)
            index = findPendingIndex()
          }
        }
        if (index >= 0) {
          logMessageEvent()
          this.pendingUnassigned[index].assignedMessageId ??= record.msgId
          this.rememberMessageOrigin(record.msgId, this.pendingUnassigned[index].originRequestId)
        }
        if (index >= 0 && record.sendStatus >= 1) this.pendingUnassigned[index].accepted.resolve()
        if (index >= 0 && record.sendStatus === 0) {
          this.rememberClaimedSendMessage(record.msgId)
          this.pendingUnassigned.splice(index, 1)[0].pending.reject(new Error('QQ send failed'))
        } else if (index >= 0 && record.sendStatus >= this.pendingUnassigned[index].minimumStatus) {
          this.rememberClaimedSendMessage(record.msgId)
          this.pendingUnassigned.splice(index, 1)[0].pending.resolve(record)
        }
      }
      let message = await this.mapMessagePrepared(record)
      const conversation = this.conversationFromRecord(record, message)
      const pendingForward = outgoing
        ? this.pendingForwards.find((item) =>
            item.conversationId === conversation.id
            && Number(record.msgTime) >= item.startedAt - 1
            && (item.messageIds.has(record.msgId)
              || (source === 'onAddSendMsg' && item.messageIds.size < item.expectedCount)))
        : undefined
      if (pendingForward) {
        pendingForward.messageIds.add(record.msgId)
        this.rememberClaimedSendMessage(record.msgId)
        this.rememberMessageOrigin(record.msgId, pendingForward.originRequestId)
        message = await this.mapMessagePrepared(record)
      }
      const pendingMerged = pendingForward?.merged || outgoing && this.pendingForwards.some((item) =>
        item.merged
        && item.conversationId === conversation.id
        && Number(record.msgTime) >= item.startedAt - 1)
      if (pendingMerged && !isMultiForwardRecord(record)) {
        log('info', `native merged-forward placeholder deferred source=${source} id=${record.msgId} peer=${record.peerUid} status=${record.sendStatus}`)
        continue
      }
      if (source === 'onRecvMsg' && !message.outgoing) {
        log('info', receivedMessageSummary(conversation, message))
      }
      const previous = (this.messages.get(message.conversationId) ?? []).find((item) => item.id === message.id)
      // 群邀请等分享会伴随一条无任何内容的占位消息，投影出去只会是客户端的空消息占位符，直接丢弃。
      if (!previous && isBlankPlaceholderMessage(message)) {
        log('info', `blank message dropped id=${message.id} conversation=${conversation.id} source=${source}`)
        continue
      }
      const pendingIntent = this.pendingReactionDesired.get(`${conversation.id}\u0000${message.id}`)
      if (pendingIntent && pendingIntent.expiresAt > Date.now()
        && (record.emojiLikesList === undefined || record.emojiLikesList.length === 0)) {
        message.reactionContext = this.mergePendingReactionIntent(
          previous?.reactionContext,
          message.reactionContext,
          pendingIntent.keys,
        )
      }
      // 部分更新事件仅修改投递或媒体状态而不携带 `emojiLikesList`，此时保留之前的回应状态。
      if (record.emojiLikesList === undefined && previous?.reactionContext) {
        message.reactionContext = previous.reactionContext
      } else if (source === 'onMsgInfoListUpdate' && message.reactionContext) {
        message = {
          ...message,
          reactionContext: await this.withReactionActors(conversation, record, message.reactionContext, 3),
        }
      }
      if (record.sendStatus === 0) {
        logMessageEvent()
        if (previous) {
          this.forgetMessage(message)
          this.dispatch({
            type: 'message-delete',
            eventId: `send-failed:${message.id}:${Date.now()}`,
            conversation,
            messageIds: [message.id],
            timestamp: Math.floor(Date.now() / 1000),
          })
        }
        log('error', `native message rejected id=${record.msgId} peer=${record.peerUid} source=${source}`)
        continue
      }
      this.rememberMessage(message)
      const previousTranscript = voiceTranscript(previous)
      const transcript = voiceTranscript(message)
      const reactionsChanged = Boolean(previous)
        && JSON.stringify(previous?.reactionContext?.reactions) !== JSON.stringify(message.reactionContext?.reactions)
      const projectionChanged = Boolean(previous)
        && messageProjectionRevision(previous!) !== messageProjectionRevision(message)
      if (source === 'onMsgInfoListUpdate' && record.emojiLikesList !== undefined) {
        this.pendingReactions.get(`${conversation.id}\u0000${message.id}`)?.resolve(
          message.reactionContext ?? { reactions: [], maxSelected: 20 },
        )
      }
      if (!previous) {
        logMessageEvent()
        if (!message.outgoing) {
          this.unackedIncomingMessages.set(conversation.id, message.id)
        }
        this.localLastReadSeq.delete(conversation.id)
        this.dispatch({ type: 'message', conversation, message })
        // 首次在进程内见到的 `onMsgInfoListUpdate` 可能针对重启前已落盘的消息，需同时补发 `message-reactions` 事件。
        if (source === 'onMsgInfoListUpdate' && record.emojiLikesList !== undefined) {
          this.dispatch({
            type: 'message-reactions',
            eventId: `reaction:${message.id}:${Date.now()}:${++this.reactionEventSequence}`,
            conversation,
            target: { conversationId: conversation.id, messageId: message.id, targetId: message.id },
            context: message.reactionContext ?? { reactions: [], maxSelected: 20 },
            timestamp: Math.floor(Date.now() / 1000),
          })
        }
      } else if (projectionChanged) {
        logMessageEvent()
        this.dispatch({
          type: 'message-edit',
          eventId: `message-info:${message.id}:${Date.now()}:${++this.messageEditEventSequence}`,
          conversation,
          message,
        })
      } else if (reactionsChanged) {
        logMessageEvent()
        this.dispatch({
          type: 'message-reactions',
          eventId: `reaction:${message.id}:${Date.now()}:${++this.reactionEventSequence}`,
          conversation,
          target: { conversationId: conversation.id, messageId: message.id, targetId: message.id },
          context: message.reactionContext ?? { reactions: [], maxSelected: 20 },
          timestamp: Math.floor(Date.now() / 1000),
        })
      } else if (verboseUpdateLog) {
        log('info', `native message duplicate suppressed source=${source} id=${message.id} peer=${record.peerUid} status=${record.sendStatus}`)
      } else {
        this.suppressedMsgInfoUpdateCount++
        const now = Date.now()
        if (this.suppressedMsgInfoUpdateLoggedAt === 0
          || now - this.suppressedMsgInfoUpdateLoggedAt >= MSG_INFO_DUPLICATE_LOG_INTERVAL_MS) {
          const count = this.suppressedMsgInfoUpdateCount
          this.suppressedMsgInfoUpdateCount = 0
          this.suppressedMsgInfoUpdateLoggedAt = now
          log('info', `native message duplicate suppressed source=${source} count=${count} latestId=${message.id} peer=${record.peerUid} status=${record.sendStatus}`)
        }
      }
      if (transcript && transcript !== previousTranscript) {
        logMessageEvent()
        this.dispatch({
          type: 'voice-transcript',
          eventId: `voice-transcript:${message.id}:${Date.now()}:${++this.voiceTranscriptEventSequence}`,
          conversation,
          messageId: message.id,
          transcript,
          timestamp: Math.floor(Date.now() / 1000),
        })
      }
    }
  }

  private async onReactionPush(push: QQGroupReactionPush): Promise<void> {
    log('info', `native reaction push group=${push.groupUin} seq=${push.messageSequence} operator=${push.operatorUid} code=${push.code} operation=${push.operation} count=${push.currentCount}`)
    const id = conversationId(CHAT_GROUP, push.groupUin)
    let conversation = this.contacts.get(id) ?? this.getConversation(id)
    let message = (this.messages.get(id) ?? [])
      .find((item) => item.msgSeq === push.messageSequence
        && !item.serviceAction && item.parts.length > 0)
    if (!message) {
      const record = await this.reactionPushTarget(conversation, push.messageSequence)
      if (!record) {
        log('warn', `native reaction push target not found group=${push.groupUin} seq=${push.messageSequence}`)
        return
      }
      message = await this.mapMessagePrepared(record)
      conversation = this.conversationFromRecord(record, message)
    }

    const previous = message.reactionContext
    let context = this.applyReactionPush(previous, push)
    if (push.currentCount > 0 && push.currentCount <= 3) {
      context = await this.hydrateReactionPushActors(conversation, message, context, push)
    }
    this.rememberMessage({
      ...message,
      reactionContext: context.reactions.length ? context : undefined,
    })
    this.rememberSeenUser({
      id: push.operatorUid,
      name: this.seenUsers.get(push.operatorUid)?.name
        ?? this.users.get(push.operatorUid)?.name
        ?? push.operatorUid,
    })
    this.pendingReactions.get(`${conversation.id}\u0000${message.id}`)?.resolve(context)
    if (reactionStateRevision(previous) === reactionStateRevision(context)) return
    this.dispatch({
      type: 'message-reactions',
      eventId: `reaction-push:${message.id}:${Date.now()}:${++this.reactionEventSequence}`,
      conversation,
      target: { conversationId: conversation.id, messageId: message.id, targetId: message.id },
      context,
      timestamp: Math.floor(Date.now() / 1000),
    })
  }

  private async reactionPushTarget(
    conversation: QQConversation,
    messageSequence: string,
  ): Promise<MsgRecord | undefined> {
    const service = this.requireMsgService()
    if (!service.getMsgsBySeqAndCount) return
    const peer = contact(conversation)
    const responses = await Promise.all([true, false].map((queryOrder) =>
      retryHistoryCall(() => service.getMsgsBySeqAndCount!(peer, messageSequence, 4, queryOrder, true))))
    return responses.flatMap((response) => response.msgList)
      .find((record) => record.msgSeq === messageSequence
        && !isServiceMessageRecord(record)
        && !isRecalledRecord(record))
  }

  private applyReactionPush(
    previous: QQReactionState | undefined,
    push: QQGroupReactionPush,
  ): QQReactionState {
    const resolved = this.reactionPushKey(push.code)
    const reactions = (previous?.reactions ?? []).map((reaction) => ({
      ...reaction,
      ...(reaction.recentActors ? { recentActors: [...reaction.recentActors] } : {}),
    }))
    const index = reactions.findIndex((reaction) => resolved.aliases.has(reaction.key))
    const existing = index >= 0 ? reactions[index]! : undefined
    if (push.currentCount <= 0) {
      if (index >= 0) reactions.splice(index, 1)
      return { reactions, maxSelected: previous?.maxSelected ?? 20 }
    }

    const actors = existing?.recentActors ? [...existing.recentActors] : []
    const actorIndex = actors.findIndex((actor) => actor.userId === push.operatorUid)
    if (actorIndex >= 0) actors.splice(actorIndex, 1)
    if (push.operation === 'add') actors.unshift({ userId: push.operatorUid })
    actors.splice(Math.min(3, push.currentCount))
    const selected = push.operatorUid === this.config?.selfUid
      ? push.operation === 'add' || undefined
      : existing?.selected
    const updated = {
      key: existing?.key ?? resolved.key,
      count: push.currentCount,
      ...(selected ? { selected } : {}),
      ...(actors.length ? { recentActors: actors } : {}),
    }
    if (index >= 0) reactions[index] = updated
    else reactions.push(updated)
    return { reactions, maxSelected: previous?.maxSelected ?? 20 }
  }

  private reactionPushKey(code: string): { key: string, aliases: Set<string> } {
    const face = reactionKey('1', code)
    const emoji = reactionKey('2', code)
    const native = this.reactionByKey.has(face) && !this.reactionByKey.has(emoji)
      ? face
      : this.reactionByKey.has(emoji) && !this.reactionByKey.has(face)
        ? emoji
        : code.length > 3 ? emoji : face
    const mapped = this.reactionByKey.get(native)?.key ?? native
    return {
      key: mapped,
      aliases: new Set([native, mapped]),
    }
  }

  private onDelete(chatType: number, peerUid: string, ids: string[]): void {
    if (!isMessageChatType(chatType)) return
    const uniqueIds = [...new Set(ids.filter(Boolean))].sort()
    if (!uniqueIds.length) return
    const now = Date.now()
    const dedupKey = `${chatType}\u0000${peerUid}\u0000${uniqueIds.join('\u0000')}`
    const previous = this.recentDeletes.get(dedupKey)
    if (previous !== undefined && now - previous < this.deleteDedupTtlMs) {
      log('info', `native message delete duplicate suppressed chatType=${chatType} peer=${peerUid} messages=${uniqueIds.join(',')}`)
      return
    }
    this.recentDeletes.set(dedupKey, now)
    if (this.recentDeletes.size > 1_024) {
      for (const [key, timestamp] of this.recentDeletes) {
        if (now - timestamp >= this.deleteDedupTtlMs) this.recentDeletes.delete(key)
      }
    }
    log('info', `native message delete chatType=${chatType} peer=${peerUid} messages=${ids.join(',')}`)
    const id = conversationId(chatType, peerUid)
    const conversation = this.contacts.get(id) ?? this.getConversation(id)
    const cached = this.messages.get(id)
    if (cached) {
      for (const messageId of uniqueIds) {
        const message = cached.find((item) => item.id === messageId)
        if (message) this.forgetMessage(message)
      }
    }
    this.dispatch({
      type: 'message-delete',
      eventId: `delete:${chatType}:${peerUid}:${uniqueIds.join(',')}:${now}`,
      conversation,
      messageIds: uniqueIds,
      timestamp: Math.floor(Date.now() / 1000),
    })
  }

  private onRecall(chatType: number, peerUid: string, msgSeq: string): void {
    if (!isMessageChatType(chatType) || !msgSeq) return
    const id = conversationId(chatType, peerUid)
    const cached = (this.messages.get(id) ?? []).find((message) => message.msgSeq === msgSeq)
    if (cached) {
      this.onDelete(chatType, peerUid, [cached.id])
      return
    }
    const service = this.requireMsgService()
    if (!service.getMsgsBySeqAndCount) {
      log('warn', `native recall could not resolve msgSeq=${msgSeq} peer=${peerUid}: getMsgsBySeqAndCount unavailable`)
      return
    }
    const peer = { chatType, peerUid, guildId: '' }
    void retryHistoryCall(() => service.getMsgsBySeqAndCount!(peer, msgSeq, 1, true, true))
      .then((result) => {
        const record = result.msgList.find((item) => item.msgSeq === msgSeq) ?? result.msgList[0]
        if (!record?.msgId) {
          log('warn', `native recall could not resolve msgSeq=${msgSeq} peer=${peerUid}: result=${result.result}`)
          return
        }
        this.onDelete(chatType, peerUid, [record.msgId])
      })
      .catch((error) => log('error', `native recall lookup failed msgSeq=${msgSeq} peer=${peerUid}`, error))
  }

  private dispatch(event: QQEvent): void {
    const eventId = String(++this.eventSequence)
    this.eventIds.set(event, eventId)
    this.recentEvents.push({ id: eventId, event })
    if (this.recentEvents.length > 2_048) this.recentEvents.splice(0, this.recentEvents.length - 2_048)
    log('info', `bridge event dispatch ${eventSummary(event)} eventId=${eventId} subscribers=${this.events.size}`)
    for (const queue of this.events) queue.push(event)
  }

  private acceptCallSignalEvent(): boolean {
    const now = Date.now()
    if (now - this.callSignalEventWindowStartedAt >= CALL_SIGNAL_EVENT_WINDOW_MS) {
      this.callSignalEventWindowStartedAt = now
      this.callSignalEventCount = 0
    }
    if (this.callSignalEventCount >= CALL_SIGNAL_MAX_EVENTS_PER_WINDOW) return false
    this.callSignalEventCount++
    return true
  }

  private rememberMessage(message: QQMessage): void {
    const messages = this.messages.get(message.conversationId) ?? []
    const existing = messages.findIndex((item) => item.id === message.id)
    if (existing >= 0) messages[existing] = message
    else messages.push(message)
    if (messages.length > 1_000) messages.splice(0, messages.length - 1_000)
    this.messages.set(message.conversationId, messages)
  }

  private forgetMessage(message: QQMessage): void {
    const messages = this.messages.get(message.conversationId)
    if (!messages) return
    const index = messages.findIndex((item) => item.id === message.id)
    if (index >= 0) messages.splice(index, 1)
    if (!messages.length) this.messages.delete(message.conversationId)
  }

  private async pollSentMessage(
    conversation: QQConversation,
    expected: PendingSendExpectation,
    startedAt: number,
    minimumStatus: number,
    signal: AbortSignal,
    sequenceHint?: string,
    owner?: typeof this.pendingUnassigned[number],
  ): Promise<MsgRecord> {
    // 部分群聊不触发最终发送完成回调：纯文本在 kSending(1) 即接受，含媒体时需等待至 kSuccess(2)。
    await sleepWithAbort(300, signal)
    const service = this.requireMsgService()
    while (true) {
      if (signal.aborted) throw signal.reason ?? new Error('send confirmation polling aborted')
      if (sequenceHint && sequenceHint !== '0' && service.getMsgsBySeqAndCount) {
        const hinted = await withTimeout(
          Promise.resolve().then(() => service.getMsgsBySeqAndCount!(
            contact(conversation), sequenceHint, 1, true, true,
          )),
          2_000,
          'QQ sequence confirmation timed out',
        ).catch((error) => {
          log('error', `send sequence confirmation failed conversation=${conversation.id} seq=${sequenceHint}`, error)
          return { result: -1, errMsg: '', msgList: [] as MsgRecord[] }
        })
        if (signal.aborted) throw signal.reason ?? new Error('send confirmation polling aborted')
        // `getMsgsBySeqAndCount(..., seq, 1, true, true)` 按 `msgSeq <= seq` 倒序取 1 条；
        // 新消息尚未入库时会返回上一条历史消息，必须严格校验精确 seq、本人发送与未认领状态；
        // 当 sendStatus >= 2 且精确命中本次发送序号时，允许 QQ 侧改写文本（与 `onMessages` 按序号认领一致）。
        const found = hinted.msgList.find((record) =>
          record.msgId !== '0'
          && record.msgSeq === sequenceHint
          && !isGrayTipRecord(record)
          && !this.isSendMessageClaimedByOther(record.msgId, owner)
          && (record.senderUid === this.config?.selfUid || SEND_FROM_SELF.has(record.sendType))
          && (record.sendStatus === 0 || (
            matchesPendingMedia(record, expected)
            && (matchesPendingText(record, expected)
              || (record.sendStatus >= 2 && (conversation.chatType === CHAT_GROUP || Number(record.msgTime) >= startedAt - 2)))
          )))
        if (found?.sendStatus === 0) {
          this.rememberClaimedSendMessage(found.msgId)
          throw new Error(`QQ send failed: ${found.msgId}`)
        }
        if (found && found.sendStatus >= minimumStatus) {
          this.rememberClaimedSendMessage(found.msgId)
          return found
        }
      }
      const response = await withTimeout(
        Promise.resolve().then(() => service.getLatestDbMsgs
          ? service.getLatestDbMsgs(contact(conversation), 20)
          : service.getMsgs(contact(conversation), '0', 20, true)),
        2_000,
        'QQ history confirmation timed out',
      ).catch((error) => {
        log('error', `send confirmation poll failed conversation=${conversation.id}`, error)
        return { result: -1, errMsg: '', msgList: [] as MsgRecord[] }
      })
      if (signal.aborted) throw signal.reason ?? new Error('send confirmation polling aborted')
      const found = response.msgList.find((record) =>
        record.msgId !== '0'
        && Number(record.msgTime) >= startedAt - 2
        && !isGrayTipRecord(record)
        && !this.isSendMessageClaimedByOther(record.msgId, owner)
        && (record.senderUid === this.config?.selfUid || SEND_FROM_SELF.has(record.sendType))
        && matchesPendingSequence(record, { expectedSequence: sequenceHint })
        && (record.sendStatus === 0 || (
          matchesPendingMedia(record, expected)
          && (matchesPendingText(record, expected)
            || Boolean(sequenceHint && sequenceHint !== '0' && record.sendStatus >= 2 && record.msgSeq === sequenceHint))
        )))
      if (found?.sendStatus === 0) {
        this.rememberClaimedSendMessage(found.msgId)
        throw new Error(`QQ send failed: ${found.msgId}`)
      }
      if (found && found.sendStatus >= minimumStatus) {
        this.rememberClaimedSendMessage(found.msgId)
        return found
      }
      await sleepWithAbort(500, signal)
    }
  }

  private upsertRecent(item: RecentContactInfo, emitRead = false): void {
    if (!isMessageChatType(item.chatType)) return
    if (item.chatType === CHAT_C2C) {
      this.rememberSeenUser({
        id: item.peerUid,
        numericId: item.peerUin || undefined,
        name: item.peerName || item.remark || item.peerUin || item.peerUid,
        avatarUrl: item.avatarUrl,
      })
    }
    const user = item.chatType === CHAT_C2C ? this.users.get(item.peerUid) : undefined
    const group = item.chatType === CHAT_GROUP ? this.groups.get(item.peerUin || item.peerUid) : undefined
    if (item.chatType === CHAT_GROUP) this.assistantMaterializedGroups.delete(item.peerUin || item.peerUid)
    const id = conversationId(item.chatType, item.peerUid)
    const current = this.contacts.get(id)
    const previousUnread = current?.unreadCount ?? 0
    const nextUnread = Number(item.unreadCnt) || 0
    if (item.msgId) {
      const candidate: MessagePosition = {
        id: item.msgId,
        timestamp: validTimestamp(item.msgTime),
        msgSeq: item.msgSeq,
      }
      const previous = this.recentTopMessages.get(id)
      if (!previous || previous.id === candidate.id || compareMessagePosition(candidate, previous) > 0) {
        this.recentTopMessages.set(id, candidate)
      }
    }
    const muted = item.chatType === CHAT_C2C
      ? (typeof item.isMsgDisturb === 'boolean' ? item.isMsgDisturb : (this.buddyMeta.get(item.peerUid)?.muted ?? current?.muted))
      : undefined
    const pinned = typeof item.topFlag === 'number'
      ? item.topFlag !== 0
      : (item.chatType === CHAT_C2C ? this.buddyMeta.get(item.peerUid)?.pinned : undefined) ?? current?.pinned
    const pinnedAt = item.topFlagTime !== undefined
      ? normalizeTimestampSec(item.topFlagTime)
      : (item.chatType === CHAT_C2C ? this.buddyMeta.get(item.peerUid)?.pinnedAt : undefined) ?? current?.pinnedAt
    const unreadMark = item.unreadFlag !== undefined
      ? parseUnreadFlag(item.unreadFlag)
      : current?.unreadMark
    const boxMentions = extractMsgBoxMentions(item.listOfSpecificEventTypeInfosInMsgBox)
    let unreadMentions: QQUnreadMentions | undefined = current?.unreadMentions
    if (nextUnread === 0) {
      unreadMentions = current?.unreadMentions !== undefined || item.atType !== undefined || boxMentions !== undefined
        ? { count: 0 }
        : undefined
    } else if (boxMentions) {
      const count = item.atType && item.atType > 0 ? Math.max(1, boxMentions.count) : boxMentions.count
      unreadMentions = { count, ...(boxMentions.messageSequences?.length ? { messageSequences: boxMentions.messageSequences } : {}) }
    } else if (item.atType !== undefined) {
      unreadMentions = item.atType > 0 ? { count: Math.max(1, current?.unreadMentions?.count ?? 0) } : { count: 0 }
    }
    let draft: QQDraft | null | undefined = current?.draft
    if (typeof item.draftFlag === 'number') {
      if (item.draftFlag > 0 && Array.isArray(item.draft) && item.draft.length) {
        const text = item.draft.map((elem) => elem.content ?? elem.custom_content ?? '').join('')
        draft = text ? { text, date: normalizeTimestampSec(item.draftTime) ?? Math.floor(Date.now() / 1000) } : null
      } else {
        draft = null
      }
    }
    if (item.chatType === CHAT_C2C && typeof item.isBlock === 'boolean') {
      this.updateBlockedUid(item.peerUid, item.isBlock, emitRead)
    }
    const conversation: QQConversation = {
      id,
      kind: item.chatType === CHAT_GROUP ? 'group' : 'direct',
      title: user?.name || group?.name || item.remark || item.peerName
        || (isDeviceChatType(item.chatType) ? '我的设备' : item.peerUin || item.peerUid),
      peerUid: item.peerUid,
      peerUin: item.peerUin || (item.chatType === CHAT_GROUP ? item.peerUid : ''),
      chatType: item.chatType,
      avatarUrl: user?.avatarUrl || group?.avatarUrl || item.avatarUrl,
      groupMsgMask: item.chatType === CHAT_GROUP ? this.groupMsgMasks.get(item.peerUin || item.peerUid) : undefined,
      muted,
      pinned,
      pinnedAt,
      unreadMark,
      unreadCount: nextUnread,
      unreadMentions,
      draft,
      // `abstractContent` 仅为有损文本摘要，lastMessage 统一通过 msgId 从消息服务拉取真实记录。
      lastMessage: current?.lastMessage,
      firstUnread: nextUnread > 0 ? current?.firstUnread : undefined,
      readInboxMaxMessage: nextUnread > 0 ? current?.readInboxMaxMessage : undefined,
    }
    const merged = this.mergeConversation(conversation)
    if (emitRead) {
      const statePatch = diffConversationState(current, merged)
      if (statePatch) {
        this.dispatch({
          type: 'conversation-state',
          conversation: merged,
          patch: statePatch,
          timestamp: Math.floor(Date.now() / 1000),
        })
      }
      this.maybeEmitUpstreamRead(
        merged,
        previousUnread,
        nextUnread,
        item.msgId || undefined,
        item.msgSeq || undefined,
        current?.unreadMentions,
        merged.unreadMentions,
      )
    }
  }

  /**
   * QQ 侧（手机 QQ / 桌面 QQ 等）未读数下降（含部分已读）或归零时推送 `read` 事件。
   * 由本进程 `markRead()` 主动触发的回显按 `localLastReadSeq` 精确抑制。
   */
  private maybeEmitUpstreamRead(
    conversation: QQConversation,
    previousUnread: number,
    nextUnread: number,
    hintedMessageId?: string,
    hintedSeq?: string,
    prevMentions?: QQUnreadMentions,
    nextMentions?: QQUnreadMentions,
  ): void {
    const unackedId = nextUnread === 0 ? this.unackedIncomingMessages.get(conversation.id) : undefined
    if (nextUnread === 0) this.unackedIncomingMessages.delete(conversation.id)
    const suppressed = this.localLastReadSeq.get(conversation.id)
    if (suppressed) {
      const isEcho = (nextUnread === 0 && suppressed.messageId === '__ALL__' && Date.now() - suppressed.at < LOCAL_READ_ECHO_FALLBACK_MS)
        || (hintedMessageId !== undefined && suppressed.messageId === hintedMessageId && nextUnread === 0)
        || (hintedSeq !== undefined && suppressed.seq !== undefined && compareDecimalSeq(hintedSeq, suppressed.seq) <= 0)
        || (!hintedSeq && Date.now() - suppressed.at < LOCAL_READ_ECHO_FALLBACK_MS)
      if (isEcho) return
      if (Date.now() - suppressed.at >= LOCAL_READ_ECHO_FALLBACK_MS) {
        this.localLastReadSeq.delete(conversation.id)
      }
    }
    const decreased = nextUnread < previousUnread
    if (!decreased && !(nextUnread === 0 && unackedId)) return
    const upToMessageId = nextUnread === 0
      ? (hintedMessageId || conversation.lastMessage?.id || this.recentTopMessages.get(conversation.id)?.id || unackedId)
      : hintedMessageId
    if (!upToMessageId && !hintedSeq && nextUnread > 0 && !decreased) return
    this.dispatch({
      type: 'read',
      conversation,
      ...(upToMessageId ? { upToMessageId } : {}),
      ...(hintedSeq ? { nativeSequence: hintedSeq } : {}),
      unreadCount: nextUnread,
      ...(nextMentions !== undefined ? { unreadMentions: nextMentions } : {}),
      clearMentions: nextUnread === 0 || (nextMentions?.count === 0 && (prevMentions?.count ?? 0) > 0),
      clearUnreadMark: nextUnread === 0,
      timestamp: Math.floor(Date.now() / 1000),
    })
  }

  private upsertBuddy(buddy: ProfileSimpleInfo, emitEvents = false): void {
    const previous = this.users.get(buddy.uid) ?? this.seenUsers.get(buddy.uid)
    const signature = buddy.baseInfo?.longNick ?? buddy.coreInfo?.longNick ?? buddy.longNick
    const user = {
      id: buddy.uid, numericId: buddy.uin, name: buddy.remark || buddy.nick || buddy.uin, avatarUrl: buddy.avatarUrl,
      signature: signature !== undefined ? signature : previous?.signature,
    }
    this.users.set(buddy.uid, user)
    this.rememberSeenUser({
      ...user,
      name: buddy.nick || buddy.remark || buddy.uin,
    })
    const prevMeta = this.buddyMeta.get(buddy.uid)
    const nextMuted = typeof buddy.isMsgDisturb === 'boolean' ? buddy.isMsgDisturb : prevMeta?.muted
    const parsedTopTime = buddy.topTime !== undefined ? normalizeTimestampSec(buddy.topTime) : undefined
    const nextPinned = parsedTopTime !== undefined ? parsedTopTime > 0 : prevMeta?.pinned
    const nextPinnedAt = parsedTopTime !== undefined ? parsedTopTime : prevMeta?.pinnedAt
    const nextBlocked = typeof buddy.isBlock === 'boolean' ? buddy.isBlock : prevMeta?.blocked
    if (nextMuted !== undefined || nextPinned !== undefined || nextPinnedAt !== undefined || nextBlocked !== undefined) {
      this.buddyMeta.set(buddy.uid, { muted: nextMuted, pinned: nextPinned, pinnedAt: nextPinnedAt, blocked: nextBlocked })
    }
    if (typeof buddy.isBlock === 'boolean') {
      this.updateBlockedUid(buddy.uid, buddy.isBlock, emitEvents && this.buddySnapshotLoaded)
    }
    const id = conversationId(CHAT_C2C, buddy.uid)
    const current = this.contacts.get(id)
    if (!current) return
    const merged = this.mergeConversation({
      id, kind: 'direct', title: user.name, peerUid: buddy.uid, peerUin: buddy.uin,
      chatType: CHAT_C2C, avatarUrl: buddy.avatarUrl, unreadCount: current?.unreadCount,
      lastMessage: current?.lastMessage,
      muted: nextMuted,
      pinned: nextPinned,
      pinnedAt: nextPinnedAt,
    })
    if (emitEvents && this.buddySnapshotLoaded) {
      const patch = diffConversationState(current, merged)
      if (patch) {
        this.dispatch({
          type: 'conversation-state',
          conversation: merged,
          patch,
          timestamp: Math.floor(Date.now() / 1000),
        })
      }
    }
  }

  private upsertProfile(profile: ProfileSimpleInfo): void {
    if (!profile.uid) return
    const previous = this.seenUsers.get(profile.uid) ?? this.users.get(profile.uid)
    const profileName = profile.coreInfo?.nick || profile.nick
    const profileAvatarUrl = profile.coreInfo?.avatarUrl || profile.avatarUrl
    const profileSignature = profile.baseInfo?.longNick ?? profile.coreInfo?.longNick ?? profile.longNick
    const user = {
      ...previous,
      id: profile.uid,
      numericId: profile.uin || previous?.numericId,
      name: profileName || previous?.name || profile.uin || profile.uid,
      avatarUrl: profileAvatarUrl || previous?.avatarUrl,
      signature: profileSignature !== undefined ? profileSignature : previous?.signature,
    }
    this.seenUsers.set(profile.uid, user)
    if (profile.uid === this.config?.selfUid || this.users.has(profile.uid)) {
      const contact = this.users.get(profile.uid)
      this.users.set(profile.uid, {
        ...user,
        name: profile.uid === this.config?.selfUid
          ? user.name
          : contact?.name || profile.remark || user.name,
      })
    }
    this.pendingUserProfiles.get(profile.uid)?.resolve()
  }

  private upsertGroupProfile(group: GroupProfileInfo & { avatarUrl?: string }): void {
    const name = group.remarkName || group.groupName || group.groupCode
    const previous = this.groups.get(group.groupCode)
    if (typeof group.cmdUinMsgMask === 'number') this.updateGroupMsgMask(group.groupCode, group.cmdUinMsgMask)
    const groupMsgMask = typeof group.cmdUinMsgMask === 'number'
      ? group.cmdUinMsgMask
      : this.groupMsgMasks.get(group.groupCode)
    this.groups.set(group.groupCode, {
      name: !isFallbackTitle(name, group.groupCode) ? name : previous?.name || name,
      avatarUrl: group.avatarUrl || previous?.avatarUrl,
      participantCount: group.memberCount ?? group.memberNum ?? previous?.participantCount,
      selfRole: mapMemberRole(group.memberRole ?? group.cmdUinPrivilege) ?? previous?.selfRole,
    })
    this.materializeGroupAssistant(group.groupCode)
    const id = conversationId(CHAT_GROUP, group.groupCode)
    const current = this.contacts.get(id)
    if (!current) return
    const pinned = typeof group.isTop === 'boolean' ? group.isTop : undefined
    const pinnedAt = group.toppedTimestamp !== undefined ? normalizeTimestampSec(group.toppedTimestamp) : undefined
    const merged = this.mergeConversation({
      id,
      kind: 'group',
      title: name,
      peerUid: group.groupCode,
      peerUin: group.groupCode,
      chatType: CHAT_GROUP,
      avatarUrl: group.avatarUrl,
      participantCount: group.memberCount ?? group.memberNum,
      selfRole: mapMemberRole(group.memberRole ?? group.cmdUinPrivilege),
      groupMsgMask,
      ...(pinned !== undefined ? { pinned } : {}),
      ...(pinnedAt !== undefined ? { pinnedAt } : {}),
    })
    if (previous) {
      const patch = diffConversationState(current, merged)
      if (patch) {
        this.dispatch({
          type: 'conversation-state',
          conversation: merged,
          patch,
          timestamp: Math.floor(Date.now() / 1000),
        })
      }
    }
  }

  private updateGroupMsgMask(groupCode: string, groupMsgMask: number, emit = true): void {
    const previousMask = this.groupMsgMasks.get(groupCode)
    this.groupMsgMasks.set(groupCode, groupMsgMask)
    const id = conversationId(CHAT_GROUP, groupCode)
    const shouldEmit = emit && this.groupMsgMasksLoaded && previousMask !== groupMsgMask
    if (groupMsgMask !== GroupMsgMask.ASSISTANT && this.assistantMaterializedGroups.delete(groupCode)) {
      const previous = this.contacts.get(id)
      this.contacts.delete(id)
      if (shouldEmit) {
        const group = this.groups.get(groupCode)
        const conversation: QQConversation = previous
          ? { ...previous, groupMsgMask }
          : {
              id, kind: 'group', title: group?.name || groupCode,
              peerUid: groupCode, peerUin: groupCode, chatType: CHAT_GROUP, groupMsgMask,
            }
        this.dispatch({
          type: 'conversation-state',
          conversation,
          patch: { groupMsgMask },
          timestamp: Math.floor(Date.now() / 1000),
        })
      }
      return
    }
    const current = this.contacts.get(id)
    let updated: QQConversation | undefined
    if (current?.chatType === CHAT_GROUP) {
      updated = this.mergeConversation({ ...current, groupMsgMask })
    }
    this.materializeGroupAssistant(groupCode)
    if (shouldEmit) {
      const group = this.groups.get(groupCode)
      const conversation = updated ?? this.contacts.get(id) ?? {
        id, kind: 'group', title: group?.name || groupCode,
        peerUid: groupCode, peerUin: groupCode, chatType: CHAT_GROUP, groupMsgMask,
      }
      this.dispatch({
        type: 'conversation-state',
        conversation,
        patch: { groupMsgMask },
        timestamp: Math.floor(Date.now() / 1000),
      })
    }
  }

  private materializeGroupAssistant(groupCode: string): void {
    if (this.groupMsgMasks.get(groupCode) !== GroupMsgMask.ASSISTANT) return
    const group = this.groups.get(groupCode)
    if (!group) return
    const id = conversationId(CHAT_GROUP, groupCode)
    const existing = this.contacts.get(id)
    if (existing?.chatType === CHAT_GROUP) {
      this.mergeConversation({ ...existing, groupMsgMask: GroupMsgMask.ASSISTANT })
      return
    }
    this.assistantMaterializedGroups.add(groupCode)
    this.mergeConversation({
      id,
      kind: 'group',
      title: group.name,
      peerUid: groupCode,
      peerUin: groupCode,
      chatType: CHAT_GROUP,
      avatarUrl: group.avatarUrl,
      participantCount: group.participantCount,
      selfRole: group.selfRole,
      groupMsgMask: GroupMsgMask.ASSISTANT,
    })
  }

  private mergeConversation(next: QQConversation): QQConversation {
    const current = this.contacts.get(next.id)
    const peerKey = next.chatType === CHAT_GROUP
      ? next.peerUin || current?.peerUin || next.peerUid
      : next.peerUid
    const profileTitle = next.chatType === CHAT_GROUP
      ? this.groups.get(peerKey)?.name
      : this.users.get(next.peerUid)?.name
    const title = firstUsefulTitle(peerKey, profileTitle, next.title, current?.title, next.peerUin, next.peerUid)
    const cacheKey = `${next.chatType === CHAT_C2C ? 'user' : 'group'}:${peerKey}`
    const avatar = isDeviceChatType(next.chatType)
      ? undefined
      : next.avatar ?? current?.avatar ?? this.avatarCache.get(cacheKey) ?? avatarMedia(cacheKey)
    if (avatar) this.avatarCache.set(cacheKey, avatar)
    const merged: QQConversation = {
      ...current,
      ...next,
      title,
      peerUin: next.peerUin || current?.peerUin || (next.chatType === CHAT_GROUP ? next.peerUid : ''),
      avatarUrl: next.avatarUrl || current?.avatarUrl,
      avatar,
      participantCount: next.participantCount
        ?? current?.participantCount
        ?? (next.chatType === CHAT_GROUP ? this.groups.get(peerKey)?.participantCount : undefined),
      selfRole: next.selfRole
        ?? current?.selfRole
        ?? (next.chatType === CHAT_GROUP ? this.groups.get(peerKey)?.selfRole : undefined),
      groupMsgMask: next.groupMsgMask
        ?? current?.groupMsgMask
        ?? (next.chatType === CHAT_GROUP ? this.groupMsgMasks.get(peerKey) : undefined),
      muted: next.muted !== undefined ? next.muted : current?.muted,
      pinned: next.pinned !== undefined ? next.pinned : current?.pinned,
      pinnedAt: next.pinnedAt !== undefined ? next.pinnedAt : current?.pinnedAt,
      unreadMark: next.unreadMark !== undefined ? next.unreadMark : current?.unreadMark,
      unreadCount: next.unreadCount ?? current?.unreadCount,
      unreadMentions: next.unreadMentions !== undefined ? next.unreadMentions : current?.unreadMentions,
      draft: next.draft !== undefined ? next.draft : current?.draft,
      lastMessage: next.lastMessage ?? current?.lastMessage,
    }
    this.contacts.set(merged.id, merged)
    return merged
  }

  private replaceBuddySnapshot(
    categories: NativeFriendGroup[],
  ): void {
    const wasLoaded = this.buddySnapshotLoaded
    const buddies = categories
      .flatMap((category) => category.buddyList)
      .filter((buddy) => buddy.uid.trim())
    const keep = new Set(buddies.map((buddy) => buddy.uid))
    if (this.config?.selfUid) keep.add(this.config.selfUid)
    for (const uid of this.users.keys()) if (!keep.has(uid)) this.users.delete(uid)

    const nextFolders: QQFolder[] = []
    const hasCategoryMeta = categories.some((category) => typeof category.categoryId === 'number')
    if (hasCategoryMeta) {
      for (const [index, category] of categories.entries()) {
        if (typeof category.categoryId !== 'number') continue
        const title = (category.categroyName ?? category.categoryName ?? '').trim() || `分组 ${category.categoryId}`
        const memberIds = [...new Set(category.buddyList.map((buddy) => buddy.uid).filter((uid) => uid && uid !== this.config?.selfUid))]
        nextFolders.push({
          id: String(category.categoryId),
          title,
          memberIds,
          order: index,
          ...(category.categoryId === 0 ? { system: true } : {}),
        })
      }
      const prevDigest = JSON.stringify(this.friendFolders)
      const nextDigest = JSON.stringify(nextFolders)
      this.friendFolders = nextFolders
      if (wasLoaded && prevDigest !== nextDigest) {
        this.dispatch({
          type: 'folders-snapshot',
          folders: nextFolders.map((folder) => ({ ...folder, memberIds: [...folder.memberIds] })),
          timestamp: Math.floor(Date.now() / 1000),
        })
      }
    }

    for (const buddy of buddies) this.upsertBuddy(buddy, wasLoaded)
    this.buddySnapshotLoaded = true
    this.resolveBuddyListUpdates()
  }

  private enrichBuddyNames(): void {
    const service = this.requireBuddyService()
    const uids = [...this.users.keys()].filter((uid) => uid !== this.config?.selfUid)
    if (!uids.length) return
    let nicks = new Map<string, string>()
    let remarks = new Map<string, string>()
    try {
      nicks = service.getBuddyNick?.(uids) ?? nicks
      remarks = service.getBuddyRemark?.(uids) ?? remarks
    } catch (error) {
      log('error', 'buddy name enrichment failed', error)
      return
    }
    for (const uid of uids) {
      const user = this.users.get(uid)
      if (!user) continue
      const name = remarks.get(uid) || nicks.get(uid) || user.name
      if (!name || name === user.name) continue
      this.users.set(uid, { ...user, name })
      const conversation = this.contacts.get(uid)
      if (conversation) this.mergeConversation({ ...conversation, title: name })
    }
  }

  private async enrichGroupMessageSender(record: MsgRecord): Promise<void> {
    if (record.chatType !== CHAT_GROUP || !record.senderUid) return
    if (record.sendNickName?.trim() || record.sendRemarkName?.trim()) return
    const existing = this.seenUsers.get(record.senderUid) ?? this.users.get(record.senderUid)
    if (existing && !isFallbackUserName(existing)) return
    const service = this.groupService as (KernelGroupService & {
      getMemberInfo?: (groupCode: string, uids: string[], forceFetch: boolean) => Promise<{ result: number, errMsg: string }>
    }) | undefined
    if (!service?.getMemberInfo) return
    const groupCode = record.peerUin || record.peerUid
    if (!groupCode) return
    const key = `${groupCode}\u0000${record.senderUid}`
    let pending = this.pendingMemberProfiles.get(key)
    if (!pending) {
      pending = deferred<MemberInfo | undefined>()
      this.pendingMemberProfiles.set(key, pending)
      const current = pending
      const timer = setTimeout(() => {
        if (this.pendingMemberProfiles.get(key) !== current) return
        this.pendingMemberProfiles.delete(key)
        current.resolve(undefined)
      }, MESSAGE_MEMBER_PROFILE_TIMEOUT_MS)
      timer.unref?.()
      void Promise.resolve()
        .then(() => service.getMemberInfo!(groupCode, [record.senderUid], false))
        .then((result) => {
          if (result.result !== 0) current.resolve(undefined)
        })
        .catch(() => current.resolve(undefined))
    }
    await pending.promise.catch(() => undefined)
  }

  private async hydrateReactionPushActors(
    conversation: QQConversation,
    message: QQMessage,
    context: QQReactionState,
    push: QQGroupReactionPush,
  ): Promise<QQReactionState> {
    const service = this.requireMsgService()
    if (!service.getMsgEmojiLikesList || !message.msgSeq) return context
    const resolved = this.reactionPushKey(push.code)
    const [emojiType, emojiId] = splitReactionKey(resolved.key)
    try {
      const actors = await this.getReactionActors(conversation, message.msgSeq, emojiId, emojiType, 3)
      if (!actors.length) return context
      const recentActors = actors.map((actor) => ({ userId: actor.tinyId }))
      return {
        ...context,
        reactions: context.reactions.map((reaction) => reaction.key === resolved.key
          ? { ...reaction, recentActors }
          : reaction),
      }
    } catch (error) {
      log('warn', `reaction actor push hydration failed conversation=${conversation.id} seq=${message.msgSeq} code=${push.code}`, error)
      return context
    }
  }

  private mergePendingReactionIntent(
    previous: QQReactionState | undefined,
    incoming: QQReactionState | undefined,
    desired: Set<string>,
  ): QQReactionState {
    const previousByKey = new Map((previous?.reactions ?? []).map((reaction) => [reaction.key, reaction]))
    const incomingByKey = new Map((incoming?.reactions ?? []).map((reaction) => [reaction.key, reaction]))
    const keys = new Set([...previousByKey.keys(), ...incomingByKey.keys(), ...desired])
    const reactions = [...keys].flatMap((key) => {
      const prior = previousByKey.get(key)
      const current = incomingByKey.get(key)
      const selected = desired.has(key)
      const count = selected
        ? Math.max(1, current?.count ?? 0, prior?.count ?? 0)
        : Math.max(0, current?.count ?? 0, prior?.count ?? 0) - (prior?.selected ? 1 : 0)
      if (!count && !selected) return []
      return [{
        ...(current ?? prior ?? { key, count }),
        key,
        count,
        ...(selected ? { selected: true } : { selected: undefined }),
      }]
    })
    return { reactions, maxSelected: incoming?.maxSelected ?? previous?.maxSelected ?? 20 }
  }

  handleNativeReceivePacket(value: unknown): void {
    const reaction = decodeGroupReactionPush(value)
    if (reaction) void this.onReactionPush(reaction).catch((error) =>
      log('error', `native reaction push failed group=${reaction.groupUin} seq=${reaction.messageSequence}`, error))
  }

  private rememberRecordSender(record: MsgRecord): void {
    if (!record.senderUid) return
    this.rememberSeenUser({
      id: record.senderUid,
      numericId: record.senderUin || undefined,
      name: record.sendNickName || record.sendRemarkName || record.senderUin || record.senderUid,
    })
  }

  private rememberSeenUser(
    candidate: { id: string, numericId?: string, name: string, avatarUrl?: string, signature?: string, bot?: true },
  ): void {
    if (!candidate.id) return
    if (candidate.bot) this.robotUids.add(candidate.id)
    const current = this.seenUsers.get(candidate.id)
    const currentFallback = !current?.name || current.name === current.id || current.name === current.numericId
    const candidateFallback = !candidate.name || candidate.name === candidate.id || candidate.name === candidate.numericId
    const keepStableSelfName = candidate.id === this.config?.selfUid && current && !currentFallback
    const { bot: _bot, ...profile } = candidate
    this.seenUsers.set(candidate.id, {
      ...current,
      ...profile,
      numericId: candidate.numericId || current?.numericId,
      name: keepStableSelfName
        ? current.name
        : !candidateFallback || currentFallback ? candidate.name : current!.name,
      avatarUrl: candidate.avatarUrl || current?.avatarUrl,
      signature: candidate.signature !== undefined ? candidate.signature : current?.signature,
    })
  }

  private conversationFromRecord(record: MsgRecord, message = this.mapMessage(record)): QQConversation {
    if (!isMessageChatType(record.chatType)) throw new Error(`unsupported QQ chat type: ${record.chatType}`)
    const id = conversationId(record.chatType, record.peerUid)
    const current = this.contacts.get(id)
    const conversation: QQConversation = {
      id,
      kind: record.chatType === CHAT_GROUP ? 'group' : 'direct',
      title: current?.title || record.peerName || record.peerUin || record.peerUid,
      peerUid: record.peerUid,
      peerUin: current?.peerUin || record.peerUin || (record.chatType === CHAT_GROUP ? record.peerUid : ''),
      chatType: record.chatType,
      avatarUrl: current?.avatarUrl,
      avatar: current?.avatar,
      unreadCount: current?.unreadCount,
      lastMessage: latestMessage(current?.lastMessage, message),
    }
    return this.mergeConversation(conversation)
  }

  private mapMessage(record: MsgRecord, context: MessageMappingContext = {}): QQMessage {
    if (!isMessageChatType(record.chatType)) throw new Error(`unsupported QQ chat type: ${record.chatType}`)
    if (!context.sender) this.rememberRecordSender(record)
    let senderId = context.sender?.id ?? (record.senderUid || record.senderUin)
    const parts: QQMessage['parts'] = []
    let replyToId: string | undefined
    let serviceAction: QQMessage['serviceAction']
    let noticeSenderName: string | undefined
    let useRecordSenderFields = true
    for (const element of record.elements ?? []) {
      const mappedSticker = mapSticker(record, element)
      if (mappedSticker) {
        const sticker = mergeKnownSticker(this.stickers.get(mappedSticker.stickerId), mappedSticker)
        this.rememberSticker(sticker)
        parts.push({ type: 'sticker', sticker })
      } else if (element.elementType === ELEMENT_TEXT && element.textElement?.content) {
        const text = element.textElement
        const mentionedId = text.atNtUid || text.atUid
        parts.push({
          type: 'text', text: text.content,
          entities: text.atType === 1
            ? [{ type: 'mention-all', offset: 0, length: text.content.length }]
            : text.atType === 2 && mentionedId ? [{
              type: 'mention', offset: 0, length: text.content.length,
              userId: mentionedId, numericId: text.atUid || undefined,
            }] : undefined,
        })
      } else if (element.elementType === ELEMENT_FACE && element.faceElement) {
        const text = element.faceElement.faceType === 5
          ? element.faceElement.spokeSummary || element.faceElement.vaspokeName
            || element.faceElement.faceText || '[戳一戳]'
          : element.faceElement.faceText || `[QQ表情 ${element.faceElement.faceIndex}]`
        if (element.faceElement.faceType === 5) {
          serviceAction = { type: 'custom', text }
        } else {
          parts.push({
            type: 'text', text,
            entities: [{
              type: 'qq-face', offset: 0, length: text.length,
              faceId: String(element.faceElement.faceIndex), faceType: element.faceElement.faceType,
            }],
          })
        }
      } else if (element.elementType === ELEMENT_AV_RECORD && element.avRecordElement) {
        serviceAction = { type: 'phone-call' }
      } else if (element.elementType === ELEMENT_REPLY && element.replyElement) {
        replyToId = this.resolvedReplyTargets.get(record.msgId)
          ?? replyTargetId(record, element.replyElement)
          ?? replyToId
      } else if (element.elementType === ELEMENT_MULTI_FORWARD && element.multiForwardMsgElement) {
        parts.push({
          type: 'multi-forward',
          title: multiForwardTitle(element.multiForwardMsgElement),
          preview: multiForwardPreview(element.multiForwardMsgElement),
          locator: {
            conversationId: context.multiForwardConversationId
              ?? conversationId(record.chatType, record.peerUid),
            rootMessageId: context.multiForwardRootId ?? record.msgId,
            ...(context.multiForwardRootId ? { parentMessageId: record.msgId } : {}),
          },
        })
      } else if (element.markdownElement?.content || element.inlineKeyboardElement) {
        if (element.markdownElement?.content) {
          parts.push({ type: 'markdown', content: element.markdownElement.content })
        }
        if (element.inlineKeyboardElement) {
          parts.push({ type: 'inline-keyboard', keyboard: element.inlineKeyboardElement })
          if (element.inlineKeyboardElement.botAppid && !context.sender && record.senderUid
            && record.senderUid !== this.config?.selfUid) {
            this.robotUids.add(record.senderUid)
          }
        }
      } else if (isArkMultiForwardRecord(record) && element.arkElement) {
        parts.push({
          type: 'multi-forward',
          title: arkMultiForwardTitle(element.arkElement.bytesData),
          preview: arkMultiForwardPreview(element.arkElement.bytesData),
          locator: {
            conversationId: context.multiForwardConversationId
              ?? conversationId(record.chatType, record.peerUid),
            rootMessageId: context.multiForwardRootId ?? record.msgId,
            ...(context.multiForwardRootId ? { parentMessageId: record.msgId } : {}),
          },
        })
      } else {
        const announcement = element.arkElement?.bytesData
          ? arkAnnouncementText(element.arkElement.bytesData)
          : undefined
        if (announcement) {
          parts.push({ type: 'text', text: announcement })
          continue
        }
        const card = structuredCard(element)
        if (card) {
          parts.push({ type: 'card', card })
          continue
        }
        if (element.grayTipElement) {
          const action = grayTipAction(
            element.grayTipElement,
            this.config?.selfUid,
            (uid) => this.seenUsers.get(uid)?.name ?? this.users.get(uid)?.name,
          )
          serviceAction = action.join
            ? { type: 'members-joined', text: action.text, ...action.join }
            : { type: 'custom', text: action.text }
          if (action.join) {
            // 入群灰条本身的 sender 是占位值，这里改挂到实际入群成员并忽略原记录的 sender 字段。
            if (action.senderId) senderId = action.senderId
            noticeSenderName = joinMemberName(action.join, senderId)
            useRecordSenderFields = false
          } else if ((!senderId || senderId === '0') && action.actorId) {
            senderId = action.actorId
          }
          continue
        }
        const media = this.mapMedia(record, element)
        if (media) parts.push({ type: 'media', media })
        else {
          const fallback = fallbackElementText(element, this.config?.selfUid)
          if (fallback) parts.push({ type: 'text', text: fallback })
        }
      }
    }
    const sender = this.seenUsers.get(senderId) ?? this.users.get(senderId)
    const recordSenderUin = useRecordSenderFields ? record.senderUin : undefined
    const senderUin = sender?.numericId || recordSenderUin
    const nativeReply = record.elements?.find((element) => element.replyElement)?.replyElement
    return {
      id: record.msgId,
      conversationId: conversationId(record.chatType, record.peerUid),
      senderId,
      sender: context.sender ?? {
        id: senderId,
        numericId: senderUin || undefined,
        name: sender?.name || noticeSenderName
          || (useRecordSenderFields
            ? record.sendNickName || record.sendRemarkName || record.senderUin || record.senderUid
            : '') || senderId,
        alias: useRecordSenderFields && record.chatType === CHAT_GROUP
          ? record.sendMemberName || undefined
          : undefined,
        avatar: senderUin && /^\d+$/.test(senderUin)
          ? qlogoAvatarMedia(senderId, senderUin)
          : undefined,
        ...this.robotField(senderId, senderUin),
      },
      timestamp: Number(record.msgTime) || Math.floor(Date.now() / 1000),
      outgoing: context.outgoing
        ?? (SEND_FROM_SELF.has(record.sendType) || record.senderUid === this.config?.selfUid),
      msgSeq: record.msgSeq,
      // 系统通知可能复用关联普通消息的 msgSeq，仅普通消息可将 msgSeq 映射为 Telegram 消息 ID。
      telegramMessageId: record.chatType === CHAT_GROUP && !serviceAction
        ? telegramMessageId(record.msgSeq)
        : undefined,
      telegramReplyToMessageId: record.chatType === CHAT_GROUP
        ? telegramMessageId(nativeReply?.replayMsgSeq)
        : undefined,
      originRequestId: this.messageOrigins.get(record.msgId),
      replyToId,
      serviceAction,
      parts,
      reactionContext: record.chatType === CHAT_GROUP && record.emojiLikesList?.length
        ? this.mapReactionState(record)
        : undefined,
    }
  }

  private async resolveGrayTipUsers(records: readonly MsgRecord[]): Promise<void> {
    const users = new Set<string>()
    for (const record of records) {
      for (const element of record.elements ?? []) {
        const json = element.grayTipElement?.jsonGrayTipElement?.jsonStr
        if (!json) continue
        try {
          const parsed = JSON.parse(json) as { items?: Array<{ type?: unknown, uid?: unknown, nm?: unknown }> }
          for (const item of parsed.items ?? []) {
            if (item.type !== 'qq' || typeof item.uid !== 'string' || !item.uid) continue
            if (item.uid === this.config?.selfUid || this.seenUsers.has(item.uid) || this.users.has(item.uid)) continue
            if (typeof item.nm === 'string' && item.nm) {
              this.rememberSeenUser({ id: item.uid, name: item.nm })
            } else {
              users.add(item.uid)
            }
          }
        } catch {}
      }
    }
    if (users.size) await this.ensureUserProfiles([...users]).catch((error) =>
      log('error', `gray-tip user profile resolve failed users=${[...users].join(',')}`, error))
  }

  private async resolveReplyTargets(records: MsgRecord[]): Promise<void> {
    const unresolvedReplies = records.filter((record) =>
      isMessageChatType(record.chatType)
      && !this.resolvedReplyTargets.has(record.msgId)
      && Boolean(record.elements?.some((element) => element.replyElement)))
    if (!unresolvedReplies.length) return
    const batchBySeq = replyTargetsBySequence(records)
    const cachedCandidates = new Map<string, { id: string, service: boolean }>()
    for (const record of unresolvedReplies) {
      const conversation = conversationId(record.chatType, record.peerUid)
      for (const message of this.messages.get(conversation) ?? []) {
        if (!message.msgSeq) continue
        const key = `${conversation}\u0000${message.msgSeq}`
        const existing = cachedCandidates.get(key)
        const service = Boolean(message.serviceAction)
        if (!existing || (existing.service && !service)) cachedCandidates.set(key, { id: message.id, service })
      }
    }
    const cachedBySeq = new Map([...cachedCandidates].map(([key, value]) => [key, value.id]))
    await Promise.all(
      unresolvedReplies.map(async (record) => {
      const reply = record.elements?.find((element) => element.replyElement)?.replyElement
      if (!reply) return
      const conversation = conversationId(record.chatType, record.peerUid)
      const direct = directReplyTargetId(reply)
      if (direct) {
        this.resolvedReplyTargets.set(record.msgId, direct)
        return
      }
      const local = reply.replayMsgSeq
        ? (batchBySeq.get(`${conversation}\u0000${reply.replayMsgSeq}`)
          ??
            cachedBySeq.get(`${conversation}\u0000${reply.replayMsgSeq}`))
        : undefined
      if (local) {
        this.resolvedReplyTargets.set(record.msgId, local)
        return
      }
      const legacy = replyTargetId(record, reply)
      if (legacy) {
        this.resolvedReplyTargets.set(record.msgId, legacy)
        return
      }
      if (reply.sourceMsgExpired) return
      const service = this.requireMsgService()
      const peer = contact(this.getConversation(conversation))
      try {
        const response = reply.replayMsgSeq && reply.replayMsgSeq !== '0' && service.getMsgsBySeqAndCount
          ? await withTimeout(
            retryHistoryCall(() => service.getMsgsBySeqAndCount!(
              peer, reply.replayMsgSeq!, record.chatType === CHAT_GROUP ? 8 : 1, true, true,
            )),
            2_000,
            'QQ reply source request timed out',
          )
          : reply.replyMsgClientSeq && reply.replyMsgTime && service.getSourceOfReplyMsgByClientSeqAndTime
            ? await withTimeout(
              service.getSourceOfReplyMsgByClientSeqAndTime(
                peer, record.msgId, reply.replyMsgClientSeq, reply.replyMsgTime,
              ),
              2_000,
              'QQ C2C reply source request timed out',
            )
            : undefined
        const target = response?.result === 0
          ? selectReplySequenceTarget(response.msgList, reply.replayMsgSeq)?.msgId
          : undefined
        if (target && target !== '0') this.resolvedReplyTargets.set(record.msgId, target)
      } catch (error) {
        log('error', `QQ reply source resolve failed message=${record.msgId} peer=${record.peerUid}`, error)
      }
      }),
    )
  }

  private mapReactionState(record: MsgRecord): QQReactionState {
    const reactions = (record.emojiLikesList ?? []).flatMap((item) => {
      const nativeKey = reactionKey(item.emojiType, item.emojiId)
      const key = this.reactionByKey.get(nativeKey)?.key ?? nativeKey
      return [{ key, count: Number(item.likesCnt) || 0, selected: item.isClicked || undefined }]
    })
    return { reactions, maxSelected: 20 }
  }

  private async loadReactionCatalog(): Promise<void> {
    const service = this.requireMsgService()
    const localRoot = this.findLocalReactionRoot()
    let configPath = localRoot ? join(localRoot, 'face_config.json') : ''
    let facePath = localRoot ? join(localRoot, 'sysface_res') : ''
    let emojiPath = localRoot ? join(localRoot, 'emoji_res') : ''
    if (!configPath || !existsSync(configPath) || !existsSync(facePath) || !existsSync(emojiPath)) {
      if (!service.getEmojiResourcePath) return
      const [configResult, faceResult, emojiResult] = await withTimeout(
        Promise.all([
          service.getEmojiResourcePath(0),
          service.getEmojiResourcePath(1),
          service.getEmojiResourcePath(2),
        ]),
        this.reactionNativeStepTimeoutMs,
        'QQ emoji resource path lookup timed out',
      )
      if (configResult.result !== 0 || faceResult.result !== 0 || emojiResult.result !== 0) {
        throw new Error(`getEmojiResourcePath: ${configResult.errMsg || faceResult.errMsg || emojiResult.errMsg}`)
      }
      configPath = configResult.resourcePath
      facePath = faceResult.resourcePath
      emojiPath = emojiResult.resourcePath
    }
    const config = JSON.parse(await readFile(configPath, 'utf8')) as {
      sysface?: Array<{
        QSid: string, QDes?: string, QHide?: string,
        AniStickerWidth?: unknown, AniStickerHeight?: unknown,
        AnimationWidth?: unknown, AnimationHeigh?: unknown,
      }>
      emoji?: Array<{ QSid: string, QCid?: string, AQLid?: string, QDes?: string, QHide?: string }>
    }
    this.faceCanvasGeometry.clear()
    const definitions: QQReactionDefinition[] = []
    const aliases = new Map<string, QQReactionDefinition>()
    const assets = new Map<string, ReactionAsset>()
    for (const item of config.emoji ?? []) {
      if (item.QHide === '1' || !item.QSid) continue
      const emojiId = item.QCid || item.AQLid
      if (!emojiId) continue
      const nativeKey = reactionKey('2', emojiId)
      let definition: QQReactionDefinition
      if (TELEGRAM_STANDARD_REACTIONS.has(item.QSid)) {
        definition = {
          key: nativeKey,
          title: cleanFaceName(item.QDes),
          presentation: { type: 'emoji', emoticon: item.QSid },
        }
      } else {
        const filePath = join(emojiPath, `emoji_${item.AQLid?.padStart(3, '0')}.png`)
        if (!item.AQLid || !existsSync(filePath)) continue
        const info = await stat(filePath)
        const dimensions = pngDimensions(await readFile(filePath))
        definition = {
          key: nativeKey,
          title: cleanFaceName(item.QDes),
          presentation: {
            type: 'custom',
            alt: item.QSid,
            resource: {
              version: Math.trunc(info.mtimeMs),
              format: 'static',
              mimeType: 'image/png',
              width: dimensions?.width ?? 56,
              height: dimensions?.height ?? 56,
              size: info.size,
              locator: { reactionKey: nativeKey },
            },
          },
        }
        assets.set(nativeKey, { path: filePath, mimeType: 'image/png' })
      }
      definitions.push(definition)
      if (item.QCid) aliases.set(reactionKey('2', item.QCid), definition)
      if (item.AQLid) aliases.set(reactionKey('2', item.AQLid), definition)
    }
    for (const item of config.sysface ?? []) {
      if (item.QHide === '1') continue
      const filePath = join(facePath, 'static', `s${item.QSid}.png`)
      if (!existsSync(filePath)) continue
      const animatedPath = join(facePath, 'apng', `s${item.QSid}.png`)
      // `sysface_res/apng` 中混有普通静态 PNG，需实际检查 acTL chunk 判断是否为 APNG。
      const animated = existsSync(animatedPath)
        && sniffStickerFileMimeType(animatedPath, false, true) === 'image/apng'
      const resourcePath = animated ? animatedPath : filePath
      const info = await stat(resourcePath)
      const dimensions = pngDimensions(await readFile(filePath))
      const key = reactionKey('1', item.QSid)
      const canvas = faceCatalogCanvasGeometry(item)
      if (canvas) this.faceCanvasGeometry.set(item.QSid, canvas)
      definitions.push({
        key,
        title: cleanFaceName(item.QDes),
        presentation: {
          type: 'custom',
          alt: '🙂',
          resource: {
            version: Math.trunc(info.mtimeMs),
            format: animated ? 'video' : 'static',
            mimeType: animated ? 'video/webm' : 'image/png',
            width: dimensions?.width ?? 128,
            height: dimensions?.height ?? 128,
            size: info.size,
            locator: { reactionKey: key },
          },
        },
      })
      assets.set(key, {
        path: resourcePath,
        mimeType: animated ? 'image/apng' : 'image/png',
      })
    }
    // 先发布本地资源已构建的目录，防止后续原生拉取卡死导致整个目录为空。
    this.publishReactionCatalog(definitions, aliases, assets)
    // 补充 `face_config.json` 未收录的新版系统表情。
    const nativeFaces = await this.loadNativeSysFaces()
    const runtimeFaces = await this.fetchRuntimeSysFaces()
    const knownKeys = new Set(definitions.map((definition) => definition.key))
    for (const face of [...nativeFaces, ...runtimeFaces]) {
      if (!face.faceId) continue
      const key = reactionKey('1', face.faceId)
      const canvas = faceCatalogCanvasGeometry(face)
      if (canvas) this.faceCanvasGeometry.set(face.faceId, canvas)
      if (knownKeys.has(key) || !face.url) continue
      knownKeys.add(key)
      const icon = this.localFaceAsset(face.faceId, this.faceIconTarget(face.faceId))
      const animated = icon?.mimeType === 'image/apng'
      definitions.push({
        key,
        title: cleanFaceName(face.name),
        presentation: {
          type: 'custom',
          alt: '🙂',
          resource: {
            version: icon?.version ?? 1,
            format: animated ? 'video' : 'static',
            mimeType: animated ? 'video/webm' : 'image/png',
            width: icon?.width ?? 128,
            height: icon?.height ?? 128,
            ...(icon ? { size: icon.size } : {}),
            locator: { reactionKey: key },
          },
        },
      })
      assets.set(key, icon
        ? { path: icon.path, mimeType: icon.mimeType }
        : { url: face.url, mimeType: 'image/png' })
    }
    // 扫描账号已下载的系统表情缓存目录，补充或更新为本地资源。
    for (const cacheRoot of this.localFaceCacheRoots()) {
      for (const faceId of await localFaceCacheIds(cacheRoot)) {
        const key = reactionKey('1', faceId)
        const cached = this.localFaceAsset(faceId, this.faceIconTarget(faceId))
        if (!cached) continue
        const animated = cached.mimeType === 'image/apng'
        const resource: Extract<QQReactionDefinition['presentation'], { type: 'custom' }>['resource'] = {
          version: cached.version,
          format: animated ? 'video' : 'static',
          mimeType: animated ? 'video/webm' : 'image/png',
          width: cached.width ?? 128,
          height: cached.height ?? 128,
          size: cached.size,
          locator: { reactionKey: key },
        }
        if (!knownKeys.has(key)) {
          knownKeys.add(key)
          definitions.push({
            key,
            title: faceId,
            presentation: { type: 'custom', alt: '🙂', resource },
          })
        } else {
          const index = definitions.findIndex((definition) => definition.key === key)
          const existing = definitions[index]
          if (existing?.presentation.type === 'custom') {
            definitions[index] = { ...existing, presentation: { ...existing.presentation, resource } }
          }
        }
        assets.set(key, { path: cached.path, mimeType: cached.mimeType })
      }
    }
    this.publishReactionCatalog(definitions, aliases, assets)
    log('info', `loaded ${definitions.length} QQ reaction definitions`)
  }

  private publishReactionCatalog(
    definitions: readonly QQReactionDefinition[],
    aliases: ReadonlyMap<string, QQReactionDefinition>,
    assets: ReadonlyMap<string, ReactionAsset>,
  ): void {
    this.reactionDefinitions = [...definitions]
    this.reactionByKey.clear()
    this.reactionAssets.clear()
    this.reactionRemoteCache.clear()
    this.reactionAssetMetadata.clear()
    for (const [key, asset] of assets) this.reactionAssets.set(key, asset)
    for (const definition of this.reactionDefinitions) this.reactionByKey.set(definition.key, definition)
    for (const [key, definition] of aliases) this.reactionByKey.set(key, definition)
  }

  private async loadNativeSysFaces(): Promise<NativeSysFace[]> {
    try {
      return await withTimeout(
        this.packetClientForSession().getSysFaces(),
        this.reactionNativeStepTimeoutMs,
        'QQ native system-face catalog timed out',
      )
    } catch (error) {
      log('warn', 'native sysface catalog refresh failed while loading reactions', error)
      return []
    }
  }

  private async fetchRuntimeSysFaces(): Promise<NativeSysFace[]> {
    const service = this.requireSession().getBaseEmojiService?.()
    if (!service?.fetchFullSysEmojis) return []
    try {
      const result = await withTimeout(
        service.fetchFullSysEmojis({
          fetchAdvaceSource: true,
          fetchBaseSource: true,
          pullMoment: 1,
          pullType: 0,
          refresh: true,
          thresholdValue: 0,
        }),
        this.reactionNativeStepTimeoutMs,
        'QQ runtime system-face catalog timed out',
      )
      if (result.result !== 0) throw new Error(result.errMsg || `result=${result.result}`)
      return extractRuntimeSysFaces(result.rsp)
    } catch (error) {
      log('warn', 'runtime base-emoji catalog refresh failed while loading reactions', error)
      return []
    }
  }

  private findLocalReactionRoot(): string | undefined {
    const userPath = this.config?.userPath
    if (!userPath) return
    const candidates = new Set<string>()
    const addGlobalRoot = (root: string | undefined) => {
      if (!root) return
      candidates.add(join(root, 'global', 'nt_data', 'Emoji', 'emoji-resource'))
      candidates.add(join(root, 'qqnt-bridge-injection', 'global', 'nt_data', 'Emoji', 'emoji-resource'))
    }
    addGlobalRoot(process.env.XDG_CONFIG_HOME)
    addGlobalRoot(process.env.HOME ? join(process.env.HOME, '.config') : undefined)

    // 不同 Linux 版本下 `userPath` 可能是账号目录或其下的 `nt_data` 目录，向上回溯父目录查找 `face_config.json`。
    let current = userPath
    for (let depth = 0; depth < 8; depth++) {
      addGlobalRoot(current)
      candidates.add(join(current, 'nt_data', 'Emoji', 'emoji-resource'))
      candidates.add(join(current, 'Emoji', 'emoji-resource'))
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
    return [...candidates].find((candidate) => existsSync(join(candidate, 'face_config.json')))
  }

  private async userAvatar(uid: string, force = true): Promise<QQMedia | undefined> {
    const cacheKey = `user:${uid}`
    const numericId = this.seenUsers.get(uid)?.numericId
      ?? this.users.get(uid)?.numericId
      ?? (uid === this.config?.selfUid ? this.config.selfUin : undefined)
    const directUrl = this.userAvatarUrl(uid)
    if (directUrl) {
      const avatar = directAvatarMedia(uid, directUrl, numericId)
      this.avatarCache.set(cacheKey, avatar)
      return avatar
    }
    if (numericId && /^\d+$/.test(numericId)) {
      const avatar = qlogoAvatarMedia(uid, numericId)
      this.avatarCache.set(cacheKey, avatar)
      return avatar
    }
    const cached = this.avatarCache.get(cacheKey)
    if (cached && !force && hasAvatarFile(cached)) return cached
    try {
      const service = this.getAvatarService()
      if (!service) return cached ?? avatarMedia(cacheKey)
      let filePath = service.getAvatarPath(uid, 0)
      log('info', `avatar lookup kind=user peer=${uid} force=${force} cached=${Boolean(cached)} path=${JSON.stringify(filePath || '')}`)
      if (force && (!filePath || !existsSync(filePath))) {
        const result = await service.forceDownloadAvatar(uid, 0).catch((error) => {
          log('error', `avatar force download threw kind=user peer=${uid}`, error)
          return undefined
        })
        if (result) log('info', `avatar force download complete kind=user peer=${uid} result=${result.result} err=${JSON.stringify(result.errMsg)}`)
        filePath = await waitForAvatarPath(() => service.getAvatarPath(uid, 0))
      }
      if (filePath && existsSync(filePath)) {
        const avatar = avatarMedia(cacheKey, filePath)
        this.avatarCache.set(cacheKey, avatar)
        return avatar
      }
      const placeholder = cached ?? avatarMedia(cacheKey)
      this.avatarCache.set(cacheKey, placeholder)
      return placeholder
    } catch (error) {
      log('error', `avatar lookup failed kind=user peer=${uid}`, error)
      const placeholder = cached ?? avatarMedia(cacheKey)
      this.avatarCache.set(cacheKey, placeholder)
      return placeholder
    }
  }

  private userAvatarUrl(uid: string): string | undefined {
    const known = this.seenUsers.get(uid)?.avatarUrl ?? this.users.get(uid)?.avatarUrl
    const cached = httpUrl(known)
    if (cached) return cached
    const method = this.buddyService?.getAvatarUrl
    if (!method) return
    try {
      const url = httpUrl(method.call(this.buddyService, [uid], 2).get(uid))
      if (!url) return
      const seen = this.seenUsers.get(uid)
      if (seen) this.seenUsers.set(uid, { ...seen, avatarUrl: url })
      const contact = this.users.get(uid)
      if (contact) this.users.set(uid, { ...contact, avatarUrl: url })
      return url
    } catch (error) {
      log('warn', `QQ avatar URL lookup failed peer=${uid}`, error)
      return
    }
  }

  private async withConversationAvatar(conversation: QQConversation, force = true): Promise<QQConversation> {
    if (isDeviceChatType(conversation.chatType)) return conversation
    const peerKey = conversation.chatType === CHAT_GROUP ? conversation.peerUin || conversation.peerUid : conversation.peerUid
    const cacheKey = `${conversation.chatType === CHAT_C2C ? 'user' : 'group'}:${peerKey}`
    const cached = conversation.avatar ?? this.avatarCache.get(cacheKey)
    if (cached && !force && hasAvatarFile(cached)) return this.mergeConversation({ ...conversation, avatar: cached })
    try {
      const service = this.getAvatarService()
      if (!service) {
        const placeholder = cached ?? avatarMedia(cacheKey)
        this.avatarCache.set(cacheKey, placeholder)
        return this.mergeConversation({ ...conversation, avatar: placeholder })
      }
      let avatar: QQMedia | undefined
      if (conversation.chatType === CHAT_C2C) {
        avatar = await this.userAvatar(conversation.peerUid, force)
      } else {
        let filePath = service.getGroupAvatarPath(peerKey, 0) || service.getConfGroupAvatarPath(peerKey)
        log('info', `avatar lookup kind=group peer=${peerKey} force=${force} cached=${Boolean(cached)} path=${JSON.stringify(filePath || '')}`)
        if (force && (!filePath || !existsSync(filePath))) {
          const result = await service.forceDownloadGroupAvatar(peerKey, 0).catch((error) => {
            log('error', `avatar force download threw kind=group peer=${peerKey}`, error)
            return undefined
          })
          if (result) log('info', `avatar force download complete kind=group peer=${peerKey} result=${result.result} err=${JSON.stringify(result.errMsg)}`)
          filePath = await waitForAvatarPath(() =>
            service.getGroupAvatarPath(peerKey, 0) || service.getConfGroupAvatarPath(peerKey))
        }
        if (filePath && existsSync(filePath)) {
          avatar = avatarMedia(cacheKey, filePath)
          this.avatarCache.set(cacheKey, avatar)
        }
      }
      const result = avatar ?? cached ?? avatarMedia(cacheKey)
      this.avatarCache.set(cacheKey, result)
      return this.mergeConversation({ ...conversation, avatar: result })
    } catch (error) {
      log('error', `avatar lookup failed kind=${conversation.kind} peer=${peerKey}`, error)
      const placeholder = cached ?? avatarMedia(cacheKey)
      this.avatarCache.set(cacheKey, placeholder)
      return this.mergeConversation({ ...conversation, avatar: placeholder })
    }
  }

  private requireSession(): KernelSession {
    if (!this.session) throw new Error('QQNT kernel is not ready')
    return this.session
  }

  private requireConfig(): InitSessionConfig {
    if (!this.config) throw new Error('QQNT kernel is not ready')
    return this.config
  }

  private packetClientForSession(): QQPacketClient {
    return (this.packetClient ??= new QQPacketClient(
      this.requireSession().getMsgService(), this.packetClientOptions,
    ))
  }

  private async directReplyPart(
    conversation: QQConversation,
    messageId?: string,
    sequenceHint?: string,
  ): Promise<DirectMessagePart> {
    let source: MsgRecord | undefined
    const service = this.requireMsgService()
    if (messageId) {
      try {
        const result = await service.getMsgsByMsgId(contact(conversation), [messageId])
        if (result.result === 0) source = result.msgList.find((record) => record.msgId === messageId)
      } catch (error) {
        log('warn', `QQ reply source lookup failed message=${messageId}`, error)
      }
    }
    // crossgram 已经知道 native seq，但本地库不一定按 msgId 存着这条目标
    // （历史淘汰、bot 消息、multi-part 合成 id 都会让上面查不到）；再用 seq 兜底。
    if (!source && sequenceHint && sequenceHint !== '0' && service.getMsgsBySeqAndCount) {
      try {
        log('info', `native API start name=getMsgsBySeqAndCount(reply-send) conversation=${conversation.id} message=${messageId ?? ''} sequence=${sequenceHint}`)
        const result = await retryHistoryCall(() => service.getMsgsBySeqAndCount!(
          contact(conversation), sequenceHint, conversation.chatType === CHAT_GROUP ? 8 : 1, true, true,
        ))
        log('info', `native API complete name=getMsgsBySeqAndCount(reply-send) conversation=${conversation.id} message=${messageId ?? ''} sequence=${sequenceHint} result=${result.result} err=${JSON.stringify(result.errMsg)} records=${result.msgList.length}`)
        if (result.result === 0) source = selectReplySequenceTarget(result.msgList, sequenceHint)
      } catch (error) {
        log('warn', `QQ reply source sequence lookup failed message=${messageId ?? ''} sequence=${sequenceHint}`, error)
      }
    }
    const config = this.requireConfig()
    let senderUid = source?.senderUid || undefined
    if (!senderUid && source?.senderUin) {
      senderUid = await this.resolveUserId(source.senderUin).catch(() => undefined)
    }
    const senderName = source?.sendMemberName?.trim()
      || source?.sendNickName?.trim()
      || source?.sendRemarkName?.trim()
      || source?.senderUin
      || undefined
    return { kind: 'reply', reply: {
      messageId: source?.msgId ?? messageId ?? '',
      sequence: source?.msgSeq ?? sequenceHint,
      clientSequence: source?.msgSeq ?? sequenceHint,
      senderUin: source?.senderUin,
      senderUid,
      senderName,
      receiverUid: source
        ? SEND_FROM_SELF.has(source.sendType) || source.senderUid === config.selfUid
            ? conversation.peerUid
            : config.selfUid
        : undefined,
      time: validTimestamp(source?.msgTime) || undefined,
      elems: replySnapshotElements(source?.elements),
      }, }
  }

  private stagingPath(kind?: 'image' | 'video' | 'file' | 'voice'): string {
    if (kind === 'image') {
      try {
        const nativeDir = this.requireSession().getRichMediaService().getRichMediaFileDir?.(
          ELEMENT_IMAGE, 1, true,
        )
        if (nativeDir) return join(nativeDir, '.qqnt-bridge-staging')
      } catch {}
    }
    return this.config?.userPath
      ? join(this.config.userPath, '.qqnt-bridge-staging')
      : this.tempPath
  }

  private async requireProtocolPeerUin(conversation: QQConversation): Promise<string> {
    if (isDeviceChatType(conversation.chatType)) return conversation.peerUin
    if (conversation.chatType === CHAT_GROUP) return conversation.peerUin || conversation.peerUid
    if (conversation.peerUin) return conversation.peerUin
    const cached = this.users.get(conversation.peerUid)?.numericId
      ?? this.seenUsers.get(conversation.peerUid)?.numericId
    if (cached) {
      this.mergeConversation({ ...conversation, peerUin: cached })
      return cached
    }
    const converted = await retryTransientInvalidArgument(
      () => this.requireSession().getUixConvertService().getUin(new Set([conversation.peerUid])),
    )
    const peerUin = converted.uinInfo.get(conversation.peerUid)
    if (!peerUin) throw new Error(`QQ user ${conversation.peerUid} could not be resolved to a UIN`)
    this.mergeConversation({ ...conversation, peerUin })
    return peerUin
  }

  private rememberMessageOrigin(messageId: string, originRequestId?: string): void {
    if (!originRequestId || !messageId || messageId === '0') return
    this.messageOrigins.delete(messageId)
    this.messageOrigins.set(messageId, originRequestId)
    while (this.messageOrigins.size > 1024) {
      const oldest = this.messageOrigins.keys().next().value as string | undefined
      if (!oldest) break
      this.messageOrigins.delete(oldest)
    }
  }

  private rememberClaimedSendMessage(messageId: string): void {
    if (!messageId || messageId === '0') return
    this.claimedSendMessageIds.delete(messageId)
    this.claimedSendMessageIds.add(messageId)
    while (this.claimedSendMessageIds.size > 1024) {
      const oldest = this.claimedSendMessageIds.values().next().value as string | undefined
      if (!oldest) break
      this.claimedSendMessageIds.delete(oldest)
    }
  }

  private isSendMessageClaimedByOther(
    messageId: string,
    owner?: typeof this.pendingUnassigned[number],
  ): boolean {
    if (!messageId || messageId === '0') return false
    if (this.claimedSendMessageIds.has(messageId)) return true
    return this.pendingUnassigned.some((item) => item !== owner && item.assignedMessageId === messageId)
  }

  /** 读取群公告列表：QQ 通过 `onGroupBulletinChange` 回调下发，这里转成等待中的 Promise。 */
  async listGroupBulletins(groupCode: string): Promise<QQGroupBulletin> {
    const service = this.requireGroupService()
    const method = service.getGroupBulletin
    if (typeof method !== 'function') throw new Error('getGroupBulletin is unavailable')
    const pending = new Promise<unknown>((resolve) => this.pendingBulletins.set(groupCode, { resolve }))
    try {
      const result = await method.call(service, groupCode)
      if (result?.result !== 0) {
        throw new Error(`getGroupBulletin failed: ${result?.errMsg ?? ''} (${result?.result})`)
      }
      const delivered = await Promise.race([
        pending,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 5_000)),
      ])
      if (delivered === undefined) throw new Error('getGroupBulletin timed out waiting for onGroupBulletinChange')
      return normalizeGroupBulletin(groupCode, delivered)
    } finally {
      this.pendingBulletins.delete(groupCode)
    }
  }

  /** 读取 qun.qq.com 的 pskey（发布、删除群公告都要带它）。 */
  private async groupBulletinPsKey(): Promise<string> {
    const session = this.requireSession() as unknown as { getTipOffService?: () => unknown }
    const service = session.getTipOffService?.() as {
      getPskey?: (domains: string[], isForNewPCQQ: boolean) => Promise<{
        result?: number
        errMsg?: string
        domainPskeyMap?: unknown
      }>
    } | undefined
    if (!service?.getPskey) throw new Error('getTipOffService().getPskey is unavailable')
    const result = await service.getPskey(['qun.qq.com'], true)
    if (typeof result?.result === 'number' && result.result !== 0) {
      throw new Error(`getPskey failed: ${result.errMsg ?? ''} (${result.result})`)
    }
    const map = result?.domainPskeyMap
    const value = map instanceof Map
      ? map.get('qun.qq.com')
      : (map as Record<string, unknown> | undefined)?.['qun.qq.com']
    if (typeof value !== 'string' || !value) throw new Error('qun.qq.com pskey is missing in the response')
    return value
  }

  /** 发布群公告；`pinned` 为 1 时置顶，0 为普通公告。 */
  async publishGroupBulletin(groupCode: string, text: string, options: { pinned?: number } = {}): Promise<void> {
    const service = this.requireGroupService()
    const method = service.publishGroupBulletin
    if (typeof method !== 'function') throw new Error('publishGroupBulletin is unavailable')
    const psKey = await this.groupBulletinPsKey()
    const result = await method.call(service, groupCode, psKey, { text, pinned: options.pinned ?? 1 })
    if (result?.result !== 0) {
      throw new Error(`publishGroupBulletin failed: ${result?.errMsg ?? ''} (${result?.result})`)
    }
  }

  /** 删除群公告；不传 feedsIds 时删掉该群当前全部公告，返回真正删掉的 feedsId。 */
  async deleteGroupBulletins(groupCode: string, feedsIds?: string[]): Promise<string[]> {
    const service = this.requireGroupService()
    const method = service.deleteGroupBulletin
    if (typeof method !== 'function') throw new Error('deleteGroupBulletin is unavailable')
    const targets = feedsIds ?? (await this.listGroupBulletins(groupCode)).feeds.map((feed) => feed.feedsId)
    if (!targets.length) return []
    const psKey = await this.groupBulletinPsKey()
    const removed: string[] = []
    for (const feedsId of targets) {
      const result = await method.call(service, groupCode, psKey, feedsId)
      if (result?.result !== 0) {
        throw new Error(`deleteGroupBulletin failed for ${feedsId}: ${result?.errMsg ?? ''} (${result?.result})`)
      }
      removed.push(feedsId)
    }
    return removed
  }

  /** 读取群加群方式与入群问题（QQ 通过 `onGroupDetailInfoChange` 回调下发）。 */
  async getGroupJoinOption(groupCode: string): Promise<QQGroupJoinOption> {
    const service = this.requireGroupService()
    const method = service.getGroupDetailInfo
    if (typeof method !== 'function') throw new Error('getGroupDetailInfo is unavailable')
    const pending = new Promise<unknown>((resolve) => this.pendingGroupDetails.set(groupCode, { resolve }))
    try {
      const result = await method.call(service, groupCode, 5)
      if (result?.result !== 0) {
        throw new Error(`getGroupDetailInfo failed: ${result?.errMsg ?? ''} (${result?.result})`)
      }
      const delivered = await Promise.race([
        pending,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 5_000)),
      ])
      if (delivered === undefined) throw new Error('getGroupDetailInfo timed out waiting for onGroupDetailInfoChange')
      const record = recordOf(delivered)
      return {
        addOption: numberField(record?.groupOption ?? record?.addOption),
        question: typeof record?.groupQuestion === 'string' ? record.groupQuestion : '',
        answer: typeof record?.groupAnswer === 'string' ? record.groupAnswer : '',
      }
    } finally {
      this.pendingGroupDetails.delete(groupCode)
    }
  }

  /**
   * 设置加群方式（`addOption`：1 任何人可进，2 管理员审批，3 禁止加群，4 回答问题，5 回答问题且管理员审批）。
   * 只有群主能改；用问题模式时 `question` 为入群问题。
   */
  async setGroupJoinOption(
    groupCode: string,
    option: { addOption: number, question?: string, answer?: string },
  ): Promise<void> {
    const service = this.requireGroupService()
    const method = service.modifyGroupDetailInfoV2
    if (typeof method !== 'function') throw new Error('modifyGroupDetailInfoV2 is unavailable')
    const request = createGroupDetailInfoV2Request(groupCode)
    request.filter.addOption = 1
    request.modifyInfo.addOption = option.addOption
    if (option.addOption === 4 || option.addOption === 5) {
      request.filter.groupQuestion = 1
      // 4 是「按答案自动通过」，5 是「问题 + 管理员审批」，后者答案位留空。
      request.filter.groupAnswer = option.addOption === 4 ? 1 : 0
      request.modifyInfo.groupQuestion = option.question ?? ''
      request.modifyInfo.groupAnswer = option.addOption === 4 ? (option.answer ?? '') : ''
    }
    const result = await method.call(service, request, 0)
    if (result?.result !== 0) {
      throw new Error(`modifyGroupDetailInfoV2 failed: ${result?.errMsg ?? ''} (${result?.result})`)
    }
  }

  /** 维护用：列出内核服务自身与原型上的方法名（只在 QQNT_BRIDGE_DEBUG_KERNEL=1 时由 HTTP 暴露）。 */
  debugKernelServiceMethods(service: string): { own: string[], inherited: string[] } {
    const target = this.debugKernelTarget(service)
    if (!target) throw new Error(`unknown kernel service: ${service}`)
    const own = Object.getOwnPropertyNames(target).sort()
    const prototype = Object.getPrototypeOf(target) as object | null
    const inherited = prototype
      ? Object.getOwnPropertyNames(prototype).filter((name) => name !== 'constructor').sort()
      : []
    return { own, inherited }
  }

  /** 维护用：把 JSON 参数原样透传给内核方法，返回值转成可 JSON 化的结构。 */
  async debugKernelCall(service: string, method: string, args: unknown[] = []): Promise<unknown> {
    const target = this.debugKernelTarget(service)
    if (!target) throw new Error(`unknown kernel service: ${service}`)
    const candidate = Reflect.get(target, method)
    if (typeof candidate !== 'function') throw new Error(`kernel method missing: ${service}.${method}`)
    const result = await Reflect.apply(candidate, target, args)
    return toDebugJson(result)
  }

  private debugKernelTarget(service: string): object | undefined {
    const session = this.session
    // `session/<getter>` 用来临时摸其他子服务，例如 session/getTipOffService。
    if (service.startsWith('session/')) {
      const getter = service.slice('session/'.length)
      const factory = session ? Reflect.get(session, getter) : undefined
      if (typeof factory !== 'function') return undefined
      return Reflect.apply(factory, session, []) as object
    }
    switch (service) {
      case 'session': return session
      case 'group': return this.requireGroupService()
      case 'msg': return this.requireMsgService()
      case 'recent': return this.requireSession().getRecentContactService()
      case 'buddy': return this.requireBuddyService()
      case 'profile': return session?.getProfileService?.()
      case 'avsdk': return session?.getAVSDKService?.()
      case 'robot': return session?.getRobotService?.()
      case 'richMedia': return session?.getRichMediaService()
      case 'avatar': return session?.getAvatarService?.()
      case 'uix': return session?.getUixConvertService()
      default: return undefined
    }
  }

  private requireMsgService(): ReturnType<KernelSession['getMsgService']> {
    return (this.msgService ??= this.requireSession().getMsgService())
  }

  private requireBuddyService(): ReturnType<KernelSession['getBuddyService']> {
    return (this.buddyService ??= this.requireSession().getBuddyService())
  }

  private requireGroupService(): ReturnType<KernelSession['getGroupService']> {
    return (this.groupService ??= this.requireSession().getGroupService())
  }

  private getAvatarService(): NonNullable<ReturnType<NonNullable<KernelSession['getAvatarService']>>> | undefined {
    if (this.avatarService) return this.avatarService
    try {
      return (this.avatarService = this.requireSession().getAvatarService?.())
    } catch {
      return
    }
  }

  private async loadStickerPackCatalog(): Promise<void> {
    if (this.stickerPackInfo.size) return
    const service = this.requireMsgService()
    if (service.fetchBottomEmojiTableList) {
      let segment = 0
      let sameSegmentTimes = 0
      for (let page = 0; page < 100; page++) {
        const result = await service.fetchBottomEmojiTableList({
          commonReqInfo: { appVersion: '', businessId: 0 },
          timeStamp: 0,
          segmentFlag: segment,
        })
        if (result.result !== 0) {
          throw new Error(`fetchBottomEmojiTableList: ${result.errMsg} (${result.result})`)
        }
        const table = result.marketEmoticonInfo
        const legacyTable = table.roamEmojiTab
        log('info', `native API complete name=fetchBottomEmojiTableList segment=${segment} next=${table.segmentFlag} tabs=${table.emojiNewTabs?.length ?? 0} legacyTabs=${(legacyTable?.ordinaryTabinfoList?.length ?? 0) + (legacyTable?.magicTabinfoList?.length ?? 0) + (legacyTable?.smallTabinfoList?.length ?? 0)} keys=${JSON.stringify(Object.keys(table))}`)
        for (const item of table.emojiNewTabs ?? []) {
          if (item.isHide || item.bottomEmojitabType !== 0) continue
          this.stickerPackInfo.set(String(item.epId), {
            epId: item.epId,
            wordingId: item.wordingId,
            tabType: item.bottomEmojitabType,
            tabName: item.tabName,
          })
        }
        for (const item of [
          ...(legacyTable?.ordinaryTabinfoList ?? []),
          ...(legacyTable?.magicTabinfoList ?? []),
          ...(legacyTable?.smallTabinfoList ?? []),
        ]) this.stickerPackInfo.set(String(item.epId), item)
        if (table.segmentFlag === -1) break
        sameSegmentTimes = table.segmentFlag === segment ? sameSegmentTimes + 1 : 0
        if (sameSegmentTimes >= 4) break
        segment = table.segmentFlag
      }
      if (this.stickerPackInfo.size) return
      // 无头会话下 `fetchBottomEmojiTableList` 可能返回空表，继续回退调用旧版漫游接口。
    }
    if (!service.fetchMarketEmoticonList) return
    let timestamp = 0
    let segment = 0
    let sameSegmentTimes = 0
    for (let page = 0; page < 100; page++) {
      const result = await service.fetchMarketEmoticonList(timestamp, segment)
      if (result.result !== 0) throw new Error(`fetchMarketEmoticonList: ${result.errMsg} (${result.result})`)
      const tab = result.marketEmoticonInfo.roamEmojiTab
      for (const item of [
        ...(tab.ordinaryTabinfoList ?? []),
        ...(tab.magicTabinfoList ?? []),
        ...(tab.smallTabinfoList ?? []),
      ]) this.stickerPackInfo.set(String(item.epId), item)
      timestamp = tab.timesTamp
      if (tab.segmentFlag === -1) return
      sameSegmentTimes = tab.segmentFlag === segment ? sameSegmentTimes + 1 : 0
      // `timesTamp` 递增期间 `segmentFlag` 可能连续多页不变，限制连续相同次数防止死循环。
      if (sameSegmentTimes >= 4) return
      segment = tab.segmentFlag
    }
    throw new Error('QQ sticker pack pagination exceeded 100 pages')
  }

  private loadFavoriteStickerPack(): Promise<QQStickerPack> {
    if (this.favoriteStickerPackPromise) return this.favoriteStickerPackPromise
    const loading = this.fetchFavoriteStickerPack()
    this.favoriteStickerPackPromise = loading
    void loading.finally(() => {
      if (this.favoriteStickerPackPromise === loading) this.favoriteStickerPackPromise = undefined
    }).catch(() => {})
    return loading
  }

  private async fetchFavoriteStickerPack(): Promise<QQStickerPack> {
    const stickers: QQSticker[] = []
    let cursor: string | undefined
    const seenCursors = new Set<string>()
    for (let pageIndex = 0; pageIndex < 100; pageIndex++) {
      const page = await this.getSavedStickers(cursor, 200)
      stickers.push(...page.stickers)
      if (!page.nextCursor) break
      if (seenCursors.has(page.nextCursor)) {
        throw new Error(`QQ favorite sticker pagination repeated cursor: ${page.nextCursor}`)
      }
      seenCursors.add(page.nextCursor)
      cursor = page.nextCursor
      if (pageIndex === 99) throw new Error('QQ favorite sticker pagination exceeded 100 pages')
    }
    return {
      packId: FAVORITE_STICKER_PACK_ID,
      title: FAVORITE_STICKER_PACK_TITLE,
      count: stickers.length,
      version: favoritePackVersion(stickers),
      stickers,
    }
  }

  private invalidateFavoriteStickerPack(): void {
    this.stickerPacks.delete(FAVORITE_STICKER_PACK_ID)
    this.favoriteStickerPackPromise = undefined
    this.lastFavoriteDigest = undefined
  }

  private handleContactUnreadCntUpdate(outer: Map<number, Map<string, NativeUnreadCountEntry>>): void {
    for (const [chatType, inner] of outer) {
      if (!isMessageChatType(chatType) || !(inner instanceof Map)) continue
      for (const [peerUid, entry] of inner) {
        if (!peerUid || !entry) continue
        const id = conversationId(chatType, peerUid)
        const current = this.contacts.get(id)
        const previousUnread = current?.unreadCount ?? 0
        const nextUnread = typeof entry.show_unread_cnt?.cnt === 'number'
          ? Math.max(0, entry.show_unread_cnt.cnt)
          : previousUnread
        const atMe = entry.atme_unread_cnt?.cnt ?? 0
        const atAll = entry.atall_unread_cnt?.cnt ?? 0
        const relatedIsAt = entry.last_related_to_me_type === 2 || entry.last_related_to_me_type === 4
        const relatedCount = relatedIsAt && typeof entry.related_to_me_cnt === 'number' ? Math.max(0, entry.related_to_me_cnt) : 0
        const mentionCount = nextUnread === 0 ? 0 : Math.max(atMe + atAll, relatedCount)
        const hasMentionField = entry.atme_unread_cnt !== undefined
          || entry.atall_unread_cnt !== undefined
          || entry.related_to_me_cnt !== undefined
          || nextUnread === 0
        const nextMentions: QQUnreadMentions | undefined = hasMentionField
          ? {
              count: mentionCount,
              ...(mentionCount > 0 && current?.unreadMentions?.messageSequences?.length
                ? { messageSequences: current.unreadMentions.messageSequences }
                : {}),
            }
          : current?.unreadMentions
        const merged = this.mergeConversation({
          ...(current ?? {
            id, kind: chatType === CHAT_GROUP ? 'group' : 'direct', title: peerUid,
            peerUid, peerUin: chatType === CHAT_GROUP ? peerUid : '', chatType,
          }),
          unreadCount: nextUnread,
          unreadMentions: nextMentions,
          ...(nextUnread === 0 ? { firstUnread: undefined, readInboxMaxMessage: undefined } : {}),
        })
        const patch = diffConversationState(current, merged)
        if (patch) {
          this.dispatch({
            type: 'conversation-state',
            conversation: merged,
            patch,
            timestamp: Math.floor(Date.now() / 1000),
          })
        }
        this.maybeEmitUpstreamRead(merged, previousUnread, nextUnread, undefined, undefined, current?.unreadMentions, nextMentions)
      }
    }
  }

  private handleMsgBoxChanged(items: ContactMsgBoxInfo[]): void {
    for (const info of items) {
      if (!info?.contact || !isMessageChatType(info.contact.chatType)) continue
      const id = conversationId(info.contact.chatType, info.contact.peerUid)
      const current = this.contacts.get(id)
      const mentions = extractMsgBoxMentions(info.listOfSpecificEventTypeInfosInMsgBox)
      if (!mentions) continue
      const merged = this.mergeConversation({
        ...(current ?? {
          id, kind: info.contact.chatType === CHAT_GROUP ? 'group' : 'direct', title: info.contact.peerUid,
          peerUid: info.contact.peerUid, peerUin: info.contact.chatType === CHAT_GROUP ? info.contact.peerUid : '',
          chatType: info.contact.chatType,
        }),
        unreadMentions: mentions,
      })
      const patch = diffConversationState(current, merged)
      if (patch) {
        this.dispatch({
          type: 'conversation-state',
          conversation: merged,
          patch,
          timestamp: Math.floor(Date.now() / 1000),
        })
      }
    }
  }

  private handleDraftUpdate(peer: { chatType: number, peerUid: string }, msgElements: MsgElement[], draftTime?: string): void {
    if (!isMessageChatType(peer.chatType)) return
    const id = conversationId(peer.chatType, peer.peerUid)
    const current = this.contacts.get(id)
    let text = ''
    let replyToSeq: string | undefined
    for (const elem of msgElements) {
      if (elem.elementType === 1 && elem.textElement?.content) {
        text += elem.textElement.content
      } else if (elem.elementType === 7 && elem.replyElement?.replayMsgSeq) {
        replyToSeq = elem.replyElement.replayMsgSeq
      }
    }
    const draft: QQDraft | null = text
      ? { text, ...(replyToSeq ? { replyToSeq } : {}), date: normalizeTimestampSec(draftTime) ?? Math.floor(Date.now() / 1000) }
      : null
    const merged = this.mergeConversation({
      ...(current ?? {
        id, kind: peer.chatType === CHAT_GROUP ? 'group' : 'direct', title: peer.peerUid,
        peerUid: peer.peerUid, peerUin: peer.chatType === CHAT_GROUP ? peer.peerUid : '',
        chatType: peer.chatType,
      }),
      draft,
    })
    const patch = diffConversationState(current, merged)
    if (patch) {
      this.dispatch({
        type: 'conversation-state',
        conversation: merged,
        patch,
        timestamp: Math.floor(Date.now() / 1000),
      })
    }
  }

  private updateBlockedUid(uid: string, blocked: boolean, emit: boolean): void {
    const had = this.blockedUids.has(uid)
    if (blocked) this.blockedUids.add(uid)
    else this.blockedUids.delete(uid)
    const prevMeta = this.buddyMeta.get(uid)
    if (prevMeta || blocked) this.buddyMeta.set(uid, { ...prevMeta, blocked })
    if (emit && had !== blocked) {
      this.dispatch({
        type: 'block',
        userId: uid,
        blocked,
        timestamp: Math.floor(Date.now() / 1000),
      })
    }
  }

  private startFavoriteStickerPoll(): void {
    if (this.favoritePollTimer) clearInterval(this.favoritePollTimer)
    if (!this.msgService?.fetchFavEmojiList) return
    this.favoritePollTimer = setInterval(() => {
      void this.checkFavoriteStickersChanged(false)
    }, FAVORITE_STICKER_POLL_INTERVAL_MS)
    this.favoritePollTimer.unref?.()
  }

  private scheduleFavoriteStickerCheck(): void {
    if (!this.msgService?.fetchFavEmojiList) return
    if (this.favoriteCheckTimer) clearTimeout(this.favoriteCheckTimer)
    this.favoriteCheckTimer = setTimeout(() => {
      this.favoriteCheckTimer = undefined
      void this.checkFavoriteStickersChanged(true)
    }, FAVORITE_STICKER_EVENT_DEBOUNCE_MS)
    this.favoriteCheckTimer.unref?.()
  }

  private async checkFavoriteStickersChanged(fromEvent: boolean): Promise<void> {
    const service = this.msgService
    if (!service?.fetchFavEmojiList) return
    try {
      const result = await service.fetchFavEmojiList('', 200, true, true)
      if (result.result !== 0) return
      const digest = favoriteListDigest(result.emojiInfoList)
      const previous = this.lastFavoriteDigest
      if ((previous !== undefined && digest !== previous) || (fromEvent && previous === undefined)) {
        this.invalidateFavoriteStickerPack()
        this.lastFavoriteDigest = digest
        this.dispatch({
          type: 'favorite-stickers-changed',
          packId: FAVORITE_STICKER_PACK_ID,
          timestamp: Math.floor(Date.now() / 1000),
        })
      } else {
        this.lastFavoriteDigest = digest
      }
    } catch (error) {
      log('warn', 'favorite sticker digest check failed', error)
    }
  }

  private findCachedMessageSeq(conversationIdValue: string, messageId: string): string | undefined {
    const conv = this.contacts.get(conversationIdValue)
    if (conv?.lastMessage?.id === messageId && conv.lastMessage.msgSeq) return conv.lastMessage.msgSeq
    const top = this.recentTopMessages.get(conversationIdValue)
    if (top?.id === messageId && top.msgSeq) return top.msgSeq
    const list = this.messages.get(conversationIdValue)
    return list?.find((item) => item.id === messageId)?.msgSeq
  }

  private resolveBuddyListUpdates(): void {
    for (const resolve of this.pendingBuddyListUpdates) resolve()
    this.pendingBuddyListUpdates.clear()
  }

  private async ensureBuddySnapshotLoaded(): Promise<void> {
    if (this.buddySnapshotLoaded) return
    await this.refreshBuddySnapshot()
  }

  private async refreshBuddySnapshot(): Promise<void> {
    let resolveWait!: () => void
    const waited = new Promise<void>((resolve) => { resolveWait = resolve })
    this.pendingBuddyListUpdates.add(resolveWait)
    try {
      await withTimeout(this.requestBuddyList(), 2_000, 'QQ buddy refresh timed out')
      await withTimeout(waited, 1_500, 'QQ buddy list callback timed out').catch(() => {})
    } finally {
      this.pendingBuddyListUpdates.delete(resolveWait)
    }
  }

  private async mapFavoriteSticker(
    item: CustomEmotionData,
  ): Promise<QQSticker> {
    const service = this.requireMsgService()
    if (item.isMarkFace && item.epId && item.eId) {
      const packageId = item.epId
      const epId = Number(packageId)
      const [details, keys] = await Promise.all([
        service.getFavMarketEmoticonInfo?.(epId, item.eId),
        service.getMarketEmoticonEncryptKeys?.(epId, [item.eId]),
      ])
      const info = details?.result === 0 ? details.favMarketEmoticonInfo : undefined
      const animated = item.isAPNG || extname(item.emoOriginalPath || item.emoPath).toLowerCase() === '.gif'
      const reference: QQStickerReference = {
        kind: 'market', packageId, stickerId: item.eId,
        name: info?.faceName || item.desc || '[表情]',
        key: keys?.result === 0 ? (keys.encryptKeyMap.get(item.eId) ?? '') : '',
        width: positiveInteger(info?.width, 240), height: positiveInteger(info?.height, 240),
        animated,
        staticPath: item.thumbPath || item.emoPath || undefined,
        dynamicPath: item.emoOriginalPath || item.emoPath || undefined,
        favoriteResId: item.resId,
      }
      reference.mimeType = await this.resolveMarketStickerMimeType(reference, Boolean(item.isAPNG))
      return {
        stickerId: marketStickerId(packageId, item.eId), packId: packageId,
        title: reference.name, format: animated ? 'animated' : 'static',
        mimeType: reference.mimeType,
        width: reference.width, height: reference.height, version: 1, reference,
      }
    }
    const path = [item.emoOriginalPath, item.emoPath, item.thumbPath].find((value) => value && existsSync(value))
      ?? (item.emoOriginalPath || item.emoPath || item.thumbPath)
    const animated = item.isAPNG || /\.(?:gif|apng)$/i.test(path)
    const local = path && existsSync(path) ? {
      ...await imageFileDimensions(path),
      size: statSync(path).size,
    } : undefined
    const reference: QQStickerReference = {
      kind: 'favorite', resId: item.resId, path,
      name: basename(path) || `${item.resId}.${animated ? 'gif' : 'png'}`,
      md5: item.md5 || undefined,
      size: local?.size, width: local?.width, height: local?.height, animated,
      mimeType: item.isAPNG ? 'image/apng' : undefined,
      url: item.url || undefined,
    }
    if ((!reference.width || !reference.height) && reference.url) {
      const metadata = await this.resolveFavoriteStickerMetadata(reference)
      reference.width ??= metadata?.width
      reference.height ??= metadata?.height
      reference.size ??= metadata?.size
      reference.mimeType ??= metadata?.mimeType
    }
    const mimeType = this.resolveFavoriteStickerMimeType(reference)
    return {
      stickerId: favoriteStickerId(item.resId, item.md5 || undefined), title: item.desc || undefined,
      format: reference.animated ? 'animated' : 'static', mimeType,
      width: reference.width, height: reference.height, size: reference.size,
      version: FAVORITE_STICKER_VERSION, reference,
    }
  }

  private async resolveFavoriteStickerMetadata(
    reference: Extract<QQStickerReference, { kind: 'favorite' }>,
  ): Promise<FavoriteStickerMetadata | undefined> {
    if (!reference.url) return
    const key = favoriteStickerAssetKey(reference)
    const cached = this.favoriteStickerMetadata.get(key)
    if (cached) return cached
    const pending = this.favoriteStickerMetadataPromises.get(key)
    if (pending) return pending
    const loading = probeRemoteStickerMetadata(reference.url).then((metadata) => {
      if (metadata) this.favoriteStickerMetadata.set(key, metadata)
      return metadata
    }).catch(() => undefined).finally(() => {
      if (this.favoriteStickerMetadataPromises.get(key) === loading) {
        this.favoriteStickerMetadataPromises.delete(key)
      }
    })
    this.favoriteStickerMetadataPromises.set(key, loading)
    return loading
  }

  private async resolveMarketStickerPath(reference: Extract<QQStickerReference, { kind: 'market' }>): Promise<{
    path: string
    encrypted: boolean
    animated: boolean
  }> {
    const key = marketStickerId(reference.packageId, reference.stickerId)
    const active = this.marketStickerAssetPromises.get(key)
    if (active) return active
    const pending = this.resolveMarketStickerPathOnce(reference).finally(() => {
      if (this.marketStickerAssetPromises.get(key) === pending) {
        this.marketStickerAssetPromises.delete(key)
      }
    })
    this.marketStickerAssetPromises.set(key, pending)
    return pending
  }

  private async resolveMarketStickerPathOnce(reference: Extract<QQStickerReference, { kind: 'market' }>): Promise<{
    path: string
    encrypted: boolean
    animated: boolean
  }> {
    if (reference.animated && reference.dynamicPath && existsSync(reference.dynamicPath)) {
      return { path: reference.dynamicPath, encrypted: true, animated: true }
    }
    const service = this.requireMsgService()
    const epId = Number(reference.packageId)
    const dynamic = service.getMarketEmoticonPath
      ? (await this.getMarketEmoticonPaths(epId, [reference.stickerId], 5)).get(reference.stickerId)
      : undefined
    if (reference.animated && dynamic?.isExist && dynamic.path && existsSync(dynamic.path)) {
      reference.dynamicPath = dynamic.path
      return { path: dynamic.path, encrypted: true, animated: true }
    }
    if (service.fetchMarketEmoticonAioImage) {
      // QQ 内部仅通过单个下载槽串行处理商城表情下载，串行排队避免并发预取在队列中超时。
      const previous = this.marketStickerDownloadTail.catch(() => undefined)
      let release!: () => void
      this.marketStickerDownloadTail = new Promise<void>((resolve) => { release = resolve })
      await previous
      try {
        if (!reference.key && service.getMarketEmoticonEncryptKeys) {
          const keys = await service.getMarketEmoticonEncryptKeys(epId, [reference.stickerId])
          if (keys.result === 0) reference.key = keys.encryptKeyMap.get(reference.stickerId) ?? ''
        }
        const result = await service.fetchMarketEmoticonAioImage({
          epId, eId: reference.stickerId, name: reference.name, encryptKey: reference.key,
          width: reference.width, height: reference.height, jobType: 0,
        })
        if (result.result !== 0) throw new Error(`fetchMarketEmoticonAioImage: ${result.errMsg} (${result.result})`)
        if (service.getMarketEmoticonPath) {
          for (let attempt = 0; attempt < 300; attempt++) {
            const downloaded = (await this.getMarketEmoticonPaths(epId, [reference.stickerId], 5))
              .get(reference.stickerId)
            if (reference.animated && downloaded?.path && existsSync(downloaded.path)) {
              reference.dynamicPath = downloaded.path
              return { path: downloaded.path, encrypted: true, animated: true }
            }
            if (attempt < 299) await delay(100)
          }
        }
      } finally {
        release()
      }
    }
    let staticPath = reference.staticPath
    if (!staticPath && service.getMarketEmoticonPath) {
      staticPath = (await this.getMarketEmoticonPaths(epId, [reference.stickerId], 4))
        .get(reference.stickerId)?.path
        || (await this.getMarketEmoticonPaths(epId, [reference.stickerId], 3))
          .get(reference.stickerId)?.path
    }
    if (!staticPath || !existsSync(staticPath)) {
      throw new QQStickerAssetNotFoundError(
        `QQ market sticker file is missing: ${reference.packageId}/${reference.stickerId}`,
      )
    }
    reference.staticPath = staticPath
    return { path: staticPath, encrypted: false, animated: false }
  }

  private async resolveMarketStickerMimeType(
    reference: Extract<QQStickerReference, { kind: 'market' }>,
    apngHint = false,
  ): Promise<'image/gif' | 'image/apng' | 'image/png'> {
    const sniffed = sniffMarketStickerMimeType(reference)
    if (sniffed) {
      this.rememberMarketStickerMime(reference, sniffed)
      return sniffed
    }
    const cached = this.stickerMimeTypes.get(marketStickerId(reference.packageId, reference.stickerId))
    if (cached === 'image/gif' || cached === 'image/apng') return cached
    if (reference.animated) {
      try {
        const resolved = await this.resolveMarketStickerPath(reference)
        if (resolved.animated) {
          const detected = stickerFileMimeType(resolved.path, resolved.encrypted, true)
          if (detected === 'image/gif' || detected === 'image/apng') {
            this.rememberMarketStickerMime(reference, detected)
            return detected
          }
        }
      } catch (error) {
        log('warn', `QQ market sticker MIME probe failed pack=${reference.packageId} sticker=${reference.stickerId}`, error)
      }
    }
    return marketStickerMimeType(reference, apngHint)
  }

  private resolveFavoriteStickerMimeType(
    reference: Extract<QQStickerReference, { kind: 'favorite' }>,
    localFilePath?: string,
  ): StickerImageMimeType {
    const filePath = localFilePath && existsSync(localFilePath)
      ? localFilePath
      : reference.path && existsSync(reference.path)
        ? reference.path
        : undefined
    const sniffed = filePath
      ? sniffStickerFileMimeType(filePath, false, reference.animated)
      : undefined
    const mimeType = sniffed
      ?? this.stickerMimeTypes.get(favoriteStickerId(reference.resId))
      ?? normalizeStickerImageMimeType(reference.mimeType)
      ?? normalizeStickerImageMimeType(imageMimeType(reference.name || reference.path, reference.animated))
      ?? 'image/png'
    reference.mimeType = mimeType
    reference.animated = isAnimatedStickerMimeType(mimeType)
    if (sniffed) this.rememberStickerMime(favoriteStickerId(reference.resId), mimeType)
    return mimeType
  }

  private async openFavoriteStickerResponse(
    reference: Extract<QQStickerReference, { kind: 'favorite' }>,
    response: Response,
    size?: number,
    cacheDigest = true,
  ): Promise<{ stream: Readable, mimeType: string, size?: number }> {
    if (!response.body) throw new Error(`QQ favorite sticker response has no body: ${reference.resId}`)
    const reader = response.body.getReader()
    const prefixChunks: Buffer[] = []
    let prefixLength = 0
    let responseDone = false
    let sniffed: StickerImageMimeType | undefined
    while (prefixLength < STICKER_MIME_SNIFF_BYTES) {
      const chunk = await reader.read()
      responseDone = chunk.done
      if (chunk.value?.length) {
        const bytes = Buffer.from(chunk.value)
        prefixChunks.push(bytes)
        prefixLength += bytes.length
      }
      const prefix = Buffer.concat(prefixChunks, prefixLength)
      sniffed = sniffStickerBytesMimeType(prefix)
      if (sniffed || responseDone || !stickerMimeNeedsMoreBytes(prefix)) break
    }
    const headerMimeType = normalizeStickerImageMimeType(response.headers.get('content-type')?.split(';', 1)[0])
    const mimeType = sniffed ?? headerMimeType ?? this.resolveFavoriteStickerMimeType(reference)
    reference.mimeType = mimeType
    reference.animated = isAnimatedStickerMimeType(mimeType)
    if (sniffed || headerMimeType) this.rememberStickerMime(favoriteStickerId(reference.resId), mimeType)
    const shouldCacheDigest = cacheDigest && response.status !== 206
    const needDimensions = !reference.width || !reference.height
    const self = this
    const stream = Readable.from((async function* () {
      const md5 = shouldCacheDigest ? createHash('md5') : undefined
      const sha1 = shouldCacheDigest ? createHash('sha1') : undefined
      const headerChunks: Buffer[] = []
      let headerBytes = 0
      let totalBytes = 0
      const observe = (chunk: Buffer) => {
        if (!shouldCacheDigest) return
        md5!.update(chunk)
        sha1!.update(chunk)
        totalBytes += chunk.length
        if (needDimensions && headerBytes < STICKER_METADATA_PROBE_BYTES) {
          const take = Math.min(chunk.length, STICKER_METADATA_PROBE_BYTES - headerBytes)
          headerChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take))
          headerBytes += take
        }
      }
      try {
        for (const chunk of prefixChunks) {
          observe(chunk)
          yield chunk
        }
        if (!responseDone) {
          while (true) {
            const chunk = await reader.read()
            if (chunk.done) break
            if (chunk.value?.length) {
              const bytes = Buffer.from(chunk.value)
              observe(bytes)
              yield bytes
            }
          }
        }
        if (shouldCacheDigest && totalBytes > 0 && (size === undefined || totalBytes === size)) {
          const dimensions = needDimensions && headerBytes > 0
            ? encodedImageDimensions(Buffer.concat(headerChunks, headerBytes))
            : undefined
          self.rememberFavoriteStickerDigest(reference, {
            size: totalBytes,
            md5: md5!.digest('hex'),
            sha1: sha1!.digest('hex'),
            width: reference.width ?? dimensions?.width,
            height: reference.height ?? dimensions?.height,
            mimeType,
          })
        }
      } finally {
        try { await reader.cancel() } catch {}
      }
    })())
    return { stream, mimeType, size }
  }

  private async stageRemoteFavoriteSticker(
    sticker: Extract<QQStickerReference, { kind: 'favorite' }>,
    cleanup: string[],
    options: { requireFile: boolean } = { requireFile: true },
  ): Promise<{ path?: string, digest: FavoriteStickerDigest }> {
    const stageKey = favoriteContentKey(sticker.resId, sticker.md5) ?? favoriteStickerAssetKey(sticker)
    const inFlight = this.favoriteStickerStagePromises.get(stageKey)
    if (inFlight) {
      const shared = await inFlight
      if (!options.requireFile || (shared.path && existsSync(shared.path))) {
        return shared
      }
    }
    let resolveShared!: (value: { path?: string, digest: FavoriteStickerDigest }) => void
    let rejectShared!: (error: unknown) => void
    const sharedPromise = new Promise<{ path?: string, digest: FavoriteStickerDigest }>((resolve, reject) => {
      resolveShared = resolve
      rejectShared = reject
    })
    // 避免主调用方出错且无等待者时出现未处理拒绝。
    sharedPromise.catch(() => undefined)
    this.favoriteStickerStagePromises.set(stageKey, sharedPromise)
    try {
      const asset = await this.openSticker(sticker, { cacheDigest: false, bypassFileCache: true })
      const stagingRoot = this.stagingPath('image')
      mkdirSync(stagingRoot, { recursive: true })
      const stagedPath = join(stagingRoot, `${randomUUID()}${safeExtension(sticker.name)}`)
      const md5 = createHash('md5')
      const sha1 = createHash('sha1')
      const headerChunks: Buffer[] = []
      let headerBytes = 0
      let size = 0
      const hasher = new Transform({
        transform(chunk, _encoding, callback) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
          md5.update(bytes)
          sha1.update(bytes)
          size += bytes.length
          if (headerBytes < STICKER_METADATA_PROBE_BYTES) {
            const take = Math.min(bytes.length, STICKER_METADATA_PROBE_BYTES - headerBytes)
            headerChunks.push(take === bytes.length ? bytes : bytes.subarray(0, take))
            headerBytes += take
          }
          callback(null, bytes)
        },
      })
      try {
        await pipeline(asset.stream, hasher, createWriteStream(stagedPath, { flags: 'wx' }))
      } catch (error) {
        await rm(stagedPath, { force: true }).catch(() => undefined)
        throw error
      }
      const dimensions = headerBytes > 0
        ? encodedImageDimensions(Buffer.concat(headerChunks, headerBytes))
        : undefined
      const mimeType = normalizeStickerImageMimeType(asset.mimeType)
        ?? this.resolveFavoriteStickerMimeType(sticker, stagedPath)
      const digest: FavoriteStickerDigest = {
        size,
        md5: md5.digest('hex'),
        sha1: sha1.digest('hex'),
        width: dimensions?.width ?? sticker.width,
        height: dimensions?.height ?? sticker.height,
        mimeType,
      }
      sticker.size = size
      sticker.md5 ??= digest.md5
      sticker.width ??= digest.width
      sticker.height ??= digest.height
      sticker.mimeType = mimeType
      sticker.animated = isAnimatedStickerMimeType(mimeType)
      this.rememberFavoriteStickerDigest(sticker, digest)
      const cachedPath = await this.storeFavoriteStickerCacheFile(stagedPath, digest)
      if (cachedPath) {
        const result = { path: cachedPath, digest }
        resolveShared(result)
        return result
      }
      cleanup.push(stagedPath)
      // 临时落盘文件由当前请求负责清理，仅向并发等待者共享摘要，不共享随时会被删除的临时路径。
      resolveShared({ digest })
      return { path: stagedPath, digest }
    } catch (error) {
      rejectShared(error)
      throw error
    } finally {
      if (this.favoriteStickerStagePromises.get(stageKey) === sharedPromise) {
        this.favoriteStickerStagePromises.delete(stageKey)
      }
    }
  }

  private async hashFavoriteLocalFile(
    filePath: string,
    sticker: Extract<QQStickerReference, { kind: 'favorite' }>,
  ): Promise<FavoriteStickerDigest> {
    const info = statSync(filePath)
    const cacheKey = `${filePath}\u0000${info.size}\u0000${info.mtimeMs}`
    const withStickerHints = (digest: FavoriteStickerDigest): FavoriteStickerDigest => ({
      ...digest,
      width: sticker.width ?? digest.width,
      height: sticker.height ?? digest.height,
      mimeType: sticker.mimeType ?? digest.mimeType,
    })
    const cached = this.favoriteStickerLocalDigests.get(cacheKey)
    if (cached) return withStickerHints(cached)
    let pending = this.favoriteStickerLocalDigestPromises.get(cacheKey)
    if (!pending) {
      const work = (async () => {
        try {
          const md5 = createHash('md5')
          const sha1 = createHash('sha1')
          const headerChunks: Buffer[] = []
          let headerBytes = 0
          let size = 0
          for await (const chunk of createReadStream(filePath)) {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
            md5.update(bytes)
            sha1.update(bytes)
            size += bytes.length
            if (headerBytes < STICKER_METADATA_PROBE_BYTES) {
              const take = Math.min(bytes.length, STICKER_METADATA_PROBE_BYTES - headerBytes)
              headerChunks.push(take === bytes.length ? bytes : bytes.subarray(0, take))
              headerBytes += take
            }
          }
          const dimensions = headerBytes > 0
            ? encodedImageDimensions(Buffer.concat(headerChunks, headerBytes))
            : undefined
          const digest: FavoriteStickerDigest = {
            size,
            md5: md5.digest('hex'),
            sha1: sha1.digest('hex'),
            width: dimensions?.width,
            height: dimensions?.height,
            mimeType: sticker.mimeType,
          }
          this.favoriteStickerLocalDigests.delete(cacheKey)
          this.favoriteStickerLocalDigests.set(cacheKey, digest)
          while (this.favoriteStickerLocalDigests.size > 512) {
            this.favoriteStickerLocalDigests.delete(this.favoriteStickerLocalDigests.keys().next().value!)
          }
          return digest
        } finally {
          if (this.favoriteStickerLocalDigestPromises.get(cacheKey) === work) {
            this.favoriteStickerLocalDigestPromises.delete(cacheKey)
          }
        }
      })()
      this.favoriteStickerLocalDigestPromises.set(cacheKey, work)
      pending = work
    }
    return withStickerHints(await pending)
  }

  private lookupFavoriteStickerDigest(
    reference: Extract<QQStickerReference, { kind: 'favorite' }>,
  ): FavoriteStickerDigest | undefined {
    const contentKey = favoriteContentKey(reference.resId, reference.md5)
    if (contentKey) {
      const byContent = this.favoriteStickerDigests.get(contentKey)
      if (byContent) {
        this.favoriteStickerDigests.delete(contentKey)
        this.favoriteStickerDigests.set(contentKey, byContent)
        return byContent
      }
    }
    const assetKey = favoriteStickerAssetKey(reference)
    const byAsset = this.favoriteStickerDigests.get(assetKey)
    if (byAsset) {
      this.favoriteStickerDigests.delete(assetKey)
      this.favoriteStickerDigests.set(assetKey, byAsset)
    }
    return byAsset
  }

  private rememberFavoriteStickerDigest(
    reference: Extract<QQStickerReference, { kind: 'favorite' }>,
    digest: FavoriteStickerDigest,
  ): void {
    const normalized: FavoriteStickerDigest = {
      size: digest.size,
      md5: digest.md5.toLowerCase(),
      sha1: digest.sha1.toLowerCase(),
      ...(digest.width ? { width: digest.width } : {}),
      ...(digest.height ? { height: digest.height } : {}),
      ...(digest.mimeType ? { mimeType: digest.mimeType } : {}),
    }
    if (!Number.isSafeInteger(normalized.size) || normalized.size <= 0
      || !/^[0-9a-f]{32}$/.test(normalized.md5)
      || !/^[0-9a-f]{40}$/.test(normalized.sha1)) {
      return
    }
    const keys = new Set<string>([normalized.md5])
    const contentKey = favoriteContentKey(reference.resId, reference.md5)
    if (contentKey) keys.add(contentKey)
    else keys.add(favoriteStickerAssetKey(reference))
    let changed = false
    for (const key of keys) {
      const existing = this.favoriteStickerDigests.get(key)
      if (!existing
        || existing.size !== normalized.size
        || existing.md5 !== normalized.md5
        || existing.sha1 !== normalized.sha1
        || existing.width !== normalized.width
        || existing.height !== normalized.height
        || existing.mimeType !== normalized.mimeType) {
        changed = true
      }
      this.favoriteStickerDigests.delete(key)
      this.favoriteStickerDigests.set(key, normalized)
    }
    while (this.favoriteStickerDigests.size > FAVORITE_STICKER_DIGEST_CACHE_LIMIT) {
      this.favoriteStickerDigests.delete(this.favoriteStickerDigests.keys().next().value!)
    }
    if (changed) this.persistFavoriteStickerDigestCache()
  }

  private loadFavoriteStickerDigestCache(): void {
    const path = this.favoriteStickerDigestCachePath()
    if (!path || !existsSync(path)) return
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
        version?: unknown
        entries?: Record<string, unknown>
      }
      if (parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') return
      for (const [key, raw] of Object.entries(parsed.entries)) {
        if (!key || !raw || typeof raw !== 'object') continue
        const entry = raw as Record<string, unknown>
        const size = typeof entry.size === 'number' ? entry.size : undefined
        const md5 = typeof entry.md5 === 'string' ? entry.md5.toLowerCase() : undefined
        const sha1 = typeof entry.sha1 === 'string' ? entry.sha1.toLowerCase() : undefined
        if (!size || !Number.isSafeInteger(size) || size <= 0
          || !md5 || !/^[0-9a-f]{32}$/.test(md5)
          || !sha1 || !/^[0-9a-f]{40}$/.test(sha1)) {
          continue
        }
        const width = typeof entry.width === 'number' && Number.isSafeInteger(entry.width) && entry.width > 0
          ? entry.width
          : undefined
        const height = typeof entry.height === 'number' && Number.isSafeInteger(entry.height) && entry.height > 0
          ? entry.height
          : undefined
        const mimeType = normalizeStickerImageMimeType(entry.mimeType)
        this.favoriteStickerDigests.set(key, {
          size,
          md5,
          sha1,
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
          ...(mimeType ? { mimeType } : {}),
        })
      }
    } catch (error) {
      log('warn', `QQ favorite sticker digest cache load failed path=${path}`, error)
    }
  }

  private persistFavoriteStickerDigestCache(): void {
    const path = this.favoriteStickerDigestCachePath()
    if (!path) return
    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(temporaryPath, `${JSON.stringify({
        version: 1,
        entries: Object.fromEntries(this.favoriteStickerDigests),
      })}\n`, 'utf8')
      renameSync(temporaryPath, path)
    } catch (error) {
      try { rmSync(temporaryPath, { force: true }) } catch {}
      log('warn', `QQ favorite sticker digest cache write failed path=${path}`, error)
    }
  }

  private favoriteStickerDigestCachePath(): string | undefined {
    if (!this.favoriteStickerDigestCacheDir) return
    const selfUin = this.config?.selfUin.replace(/[^0-9A-Za-z_-]/g, '')
    return selfUin ? join(this.favoriteStickerDigestCacheDir, `${selfUin}.json`) : undefined
  }

  private favoriteStickerCacheFilePath(md5: string): string | undefined {
    if (!this.favoriteStickerFileCacheDir) return
    const normalized = normalizeNativeHash(md5)
    if (!normalized || !/^[0-9a-f]{32}$/.test(normalized)) return
    return join(this.favoriteStickerFileCacheDir, `${normalized}.cache`)
  }

  private findCachedFavoriteStickerFile(
    reference: Extract<QQStickerReference, { kind: 'favorite' }>,
  ): string | undefined {
    if (!this.favoriteStickerFileCacheDir) return
    const candidates = new Set<string>()
    const digest = this.lookupFavoriteStickerDigest(reference)
    if (digest?.md5) candidates.add(digest.md5)
    const contentKey = favoriteContentKey(reference.resId, reference.md5)
    if (contentKey) candidates.add(contentKey)
    for (const key of candidates) {
      const path = this.favoriteStickerCacheFilePath(key)
      if (!path || !existsSync(path)) continue
      try {
        const info = statSync(path)
        if (!info.isFile() || info.size <= 0) continue
        const now = new Date()
        utimesSync(path, now, now)
        return path
      } catch {
        continue
      }
    }
    return undefined
  }

  private async storeFavoriteStickerCacheFile(
    stagedPath: string,
    digest: FavoriteStickerDigest,
  ): Promise<string | undefined> {
    if (!this.favoriteStickerFileCacheDir
      || digest.size <= 0
      || digest.size > Math.min(FAVORITE_STICKER_FILE_CACHE_MAX_SINGLE_BYTES, this.favoriteStickerFileCacheMaxBytes)) {
      return undefined
    }
    const targetPath = this.favoriteStickerCacheFilePath(digest.md5)
    if (!targetPath) return undefined
    try {
      mkdirSync(this.favoriteStickerFileCacheDir, { recursive: true })
      try {
        await rename(stagedPath, targetPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        const temporaryPath = `${targetPath}.${randomUUID()}.tmp`
        try {
          await copyFile(stagedPath, temporaryPath)
          await rename(temporaryPath, targetPath)
        } catch (copyError) {
          await rm(temporaryPath, { force: true }).catch(() => undefined)
          throw copyError
        }
        await rm(stagedPath, { force: true }).catch(() => undefined)
      }
      this.pruneFavoriteStickerFileCache(targetPath)
      return targetPath
    } catch (error) {
      log('warn', `QQ favorite sticker cache store failed path=${targetPath}`, error)
      return undefined
    }
  }

  private pruneFavoriteStickerFileCache(keepPath?: string): void {
    if (!this.favoriteStickerFileCacheDir || !existsSync(this.favoriteStickerFileCacheDir)) return
    try {
      const entries: Array<{ path: string, size: number, mtimeMs: number }> = []
      let totalBytes = 0
      for (const name of readdirSync(this.favoriteStickerFileCacheDir)) {
        if (!name.endsWith('.cache')) continue
        const path = join(this.favoriteStickerFileCacheDir, name)
        try {
          const info = statSync(path)
          if (!info.isFile()) continue
          entries.push({ path, size: info.size, mtimeMs: info.mtimeMs })
          totalBytes += info.size
        } catch {}
      }
      if (totalBytes <= this.favoriteStickerFileCacheMaxBytes && entries.length <= FAVORITE_STICKER_FILE_CACHE_MAX_FILES) {
        return
      }
      entries.sort((left, right) => left.mtimeMs - right.mtimeMs)
      let remainingCount = entries.length
      for (const entry of entries) {
        if (totalBytes <= this.favoriteStickerFileCacheMaxBytes && remainingCount <= FAVORITE_STICKER_FILE_CACHE_MAX_FILES) {
          break
        }
        if (keepPath && entry.path === keepPath) continue
        try {
          rmSync(entry.path, { force: true })
          totalBytes -= entry.size
          remainingCount--
        } catch {}
      }
    } catch (error) {
      log('warn', `QQ favorite sticker cache prune failed dir=${this.favoriteStickerFileCacheDir}`, error)
    }
  }

  private loadMarketStickerMimeCache(): void {
    const path = this.marketStickerMimeCachePath()
    if (!path || !existsSync(path)) return
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
        version?: unknown
        mimeTypes?: Record<string, unknown>
      }
      if (parsed.version !== 1 || !parsed.mimeTypes || typeof parsed.mimeTypes !== 'object') return
      for (const [stickerId, mimeType] of Object.entries(parsed.mimeTypes)) {
        if (parseMarketStickerId(stickerId) && (mimeType === 'image/gif' || mimeType === 'image/apng')) {
          this.stickerMimeTypes.set(stickerId, mimeType)
        } else if (parseFavoriteStickerId(stickerId) && normalizeStickerImageMimeType(mimeType)) {
          this.stickerMimeTypes.set(stickerId, normalizeStickerImageMimeType(mimeType)!)
        }
      }
    } catch (error) {
      log('warn', `QQ market sticker MIME cache load failed path=${path}`, error)
    }
  }

  private rememberMarketStickerMime(
    reference: Extract<QQStickerReference, { kind: 'market' }>,
    mimeType: 'image/gif' | 'image/apng',
  ): void {
    const stickerId = marketStickerId(reference.packageId, reference.stickerId)
    reference.mimeType = mimeType
    this.rememberStickerMime(stickerId, mimeType)
  }

  private rememberStickerMime(stickerId: string, mimeType: StickerImageMimeType): void {
    if (this.stickerMimeTypes.get(stickerId) === mimeType) return
    this.stickerMimeTypes.set(stickerId, mimeType)
    const path = this.marketStickerMimeCachePath()
    if (!path) return
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, `${JSON.stringify({
        version: 1,
        mimeTypes: Object.fromEntries([...this.stickerMimeTypes].sort(([left], [right]) =>
          left.localeCompare(right))),
      }, null, 2)}\n`, 'utf8')
    } catch (error) {
      log('warn', `QQ market sticker MIME cache write failed path=${path}`, error)
    }
  }

  private marketStickerMimeCachePath(): string | undefined {
    if (!this.marketStickerMimeCacheDir) return
    const selfUin = this.config?.selfUin.replace(/[^0-9A-Za-z_-]/g, '')
    return selfUin ? join(this.marketStickerMimeCacheDir, `${selfUin}.json`) : undefined
  }

  private async getMarketEmoticonPaths(
    epId: number,
    eIds: string[],
    serviceType: number,
  ): Promise<Map<string, { isExist: boolean, path: string }>> {
    const method = this.requireMsgService().getMarketEmoticonPath
    if (!method) return new Map()
    const response = await method(epId, eIds, serviceType)
    if (response instanceof Map) return response
    if (response.result !== 0) {
      throw new Error(`getMarketEmoticonPath: ${response.errMsg} (${response.result})`)
    }
    return response.pathMap
  }

  private async findFavoriteResId(
    reference: Extract<QQStickerReference, { kind: 'market' }>,
  ): Promise<string | undefined> {
    const service = this.requireMsgService()
    if (!service.fetchFavEmojiList) return
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      const result = await service.fetchFavEmojiList(cursor ?? '', 200, true, cursor === undefined)
      if (result.result !== 0) throw new Error(`fetchFavEmojiList: ${result.errMsg} (${result.result})`)
      const found = result.emojiInfoList.find((item) =>
        item.isMarkFace && item.epId === reference.packageId && item.eId === reference.stickerId)
      if (found) return found.resId
      const next = result.emojiInfoList.at(-1)?.resId
      if (result.emojiInfoList.length < 200 || !next || next === cursor) return
      cursor = next
    }
  }

  private async latestRecords(conversation: QQConversation, limit: number): Promise<MsgRecord[]> {
    const service = this.requireMsgService()
    if (service.getLatestDbMsgs) {
      const result = await service.getLatestDbMsgs(contact(conversation), limit)
      if (result.result === 0) return result.msgList
    }
    const result = await service.getMsgs(contact(conversation), '0', limit, true)
    return result.result === 0 ? result.msgList : []
  }

  private async waitForForwardedMessages(
    conversation: QQConversation,
    before: Set<string>,
    expected: number,
    startedAt: number,
    requireMergedCard = false,
  ): Promise<QQMessage[]> {
    const deadline = Date.now() + Math.min(this.sendTimeoutMs, 20_000)
    do {
      const records = await this.latestRecords(conversation, Math.max(50, expected * 4))
      const forwarded = records.filter(
        (record) =>
        !before.has(record.msgId)
        && Number(record.msgTime) >= startedAt - 1
        && (SEND_FROM_SELF.has(record.sendType) || record.senderUid === this.config?.selfUid)
        // `onAddSendMsg` 在 sendStatus=1 时可能携带上一条群消息的 msgSeq，需等待 sendStatus >= 2。
        && record.sendStatus >= 2
        && (!requireMergedCard || isMultiForwardRecord(record)),
      )
      if (forwarded.length >= expected) {
        return Promise.all(forwarded.slice(0, expected).reverse().map(async (record) => {
          const message = await this.mapMessagePrepared(record)
          this.rememberMessage(message)
          return message
        }))
      }
      await delay(100)
    } while (Date.now() < deadline)
    throw new Error(`QQ did not expose ${expected} ${requireMergedCard ? 'merged-forward card' : 'forwarded message'}(s) in ${conversation.id}`)
  }
}

function messageProjectionRevision(message: QQMessage): string {
  return JSON.stringify([
    message.msgSeq,
    message.telegramMessageId,
    message.telegramReplyToMessageId,
    message.replyToId,
  ])
}

function reactionStateRevision(state: QQReactionState | undefined): string {
  return JSON.stringify((state?.reactions ?? [])
    .map((reaction) => ({
      key: reaction.key,
      count: reaction.count,
      selected: Boolean(reaction.selected),
      recentActors: (reaction.recentActors ?? []).map((actor) => actor.userId),
    }))
    .sort((left, right) => left.key.localeCompare(right.key)))
}

function contact(conversation: QQConversation) {
  return { chatType: conversation.chatType, peerUid: conversation.peerUid, guildId: '' }
}

function isDeviceChatType(chatType: number): chatType is 8 | 134 {
  return chatType === CHAT_DATA_LINE || chatType === CHAT_DATA_LINE_MOBILE
}

function isMessageChatType(chatType: number): chatType is 1 | 2 | 8 | 134 {
  return chatType === CHAT_C2C || chatType === CHAT_GROUP || isDeviceChatType(chatType)
}

function latestMessage(current: QQMessage | undefined, candidate: QQMessage): QQMessage {
  if (!current || current.id === candidate.id) return candidate
  return compareMessagePosition(candidate, current) > 0 ? candidate : current
}

function compareMessagePosition(left: MessagePosition, right: MessagePosition): number {
  const leftSeq = numericSequence(left.msgSeq)
  const rightSeq = numericSequence(right.msgSeq)
  if (leftSeq !== undefined && rightSeq !== undefined && leftSeq !== rightSeq) {
    return leftSeq > rightSeq ? 1 : -1
  }
  if (left.timestamp !== right.timestamp) return left.timestamp > right.timestamp ? 1 : -1
  return 0
}

function numericSequence(value: string | undefined): bigint | undefined {
  return value && /^\d+$/.test(value) ? BigInt(value) : undefined
}

function validTimestamp(value: string | undefined): number {
  const timestamp = Number(value)
  return Number.isFinite(timestamp) && timestamp > 0 ? Math.trunc(timestamp) : 0
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function safeFlashTransferName(value: string): string {
  const leaf = basename(value.replace(/\0/gu, '')).replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_')
    .replace(/[. ]+$/u, '').slice(0, 180)
  if (!leaf || leaf === '.' || leaf === '..') return 'file'
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(leaf) ? `_${leaf}` : leaf
}

function flashTransferRemoteHashes(
  locator: QQMediaLocator,
  expectedSize: number,
): { md5: string, sha1: string } {
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
    throw new QQFlashTransferError(`QQ flash transfer file has an invalid size: ${locator.fileName}`)
  }
  const locatorSize = locator.fileSize === undefined ? undefined : Number(locator.fileSize)
  if (locatorSize !== undefined && (!Number.isSafeInteger(locatorSize) || locatorSize !== expectedSize)) {
    throw new QQFlashTransferError(
      `QQ remote media size mismatch for ${locator.fileName}: expected ${expectedSize}, got ${locator.fileSize}`,
    )
  }
  const md5 = locator.md5?.toLowerCase()
  const sha1 = locator.sha?.toLowerCase()
  if (!md5 || !/^[a-f0-9]{32}$/u.test(md5) || !sha1 || !/^[a-f0-9]{40}$/u.test(sha1)) {
    throw new QQFlashTransferError(
      `QQ remote media has no reusable MD5/SHA-1 identity: ${locator.fileName}`,
    )
  }
  return { md5, sha1 }
}

async function hashFlashTransferPath(
  path: string,
  expectedSize: number,
): Promise<{ md5: string, sha1: string, sha1State: Buffer[] }> {
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
    throw new Error('flash transfer file size must be a positive safe integer')
  }
  const md5 = createHash('md5')
  const sha1 = createHash('sha1')
  const intermediateSha1 = new FlashSha1IntermediateState()
  const sha1State: Buffer[] = []
  let buffered = Buffer.alloc(0)
  let received = 0
  const consume = (block: Buffer) => {
    md5.update(block)
    sha1.update(block)
    if (block.length === FLASH_TRANSFER_BLOCK_SIZE) {
      intermediateSha1.update(block)
      sha1State.push(intermediateSha1.digest())
    }
  }
  for await (const value of createReadStream(path, { highWaterMark: FLASH_TRANSFER_BLOCK_SIZE })) {
    const chunk = Buffer.from(value)
    received += chunk.length
    if (received > expectedSize) throw new Error(`flash transfer staged file exceeded ${expectedSize} bytes`)
    buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk
    while (buffered.length >= FLASH_TRANSFER_BLOCK_SIZE) {
      consume(Buffer.from(buffered.subarray(0, FLASH_TRANSFER_BLOCK_SIZE)))
      buffered = Buffer.from(buffered.subarray(FLASH_TRANSFER_BLOCK_SIZE))
    }
  }
  if (received !== expectedSize) {
    throw new Error(`flash transfer staged file size mismatch: expected ${expectedSize}, received ${received}`)
  }
  if (buffered.length) consume(buffered)
  const sha1Hex = sha1.digest('hex')
  const finalSha1 = Buffer.from(sha1Hex, 'hex')
  if (expectedSize % FLASH_TRANSFER_BLOCK_SIZE === 0) sha1State[sha1State.length - 1] = finalSha1
  else sha1State.push(finalSha1)
  return { md5: md5.digest('hex'), sha1: sha1Hex, sha1State }
}

async function hashHighwaySha1Checkpoints(path: string, expectedSize: number): Promise<string[]> {
  const { sha1State } = await hashFlashTransferPath(path, expectedSize)
  return sha1State.map((value) => value.toString('hex'))
}

class FlashSha1IntermediateState {
  private h0 = 0x67452301
  private h1 = 0xefcdab89
  private h2 = 0x98badcfe
  private h3 = 0x10325476
  private h4 = 0xc3d2e1f0
  private readonly words = new Uint32Array(80)

  update(input: Uint8Array): void {
    const buffer = Buffer.from(input)
    if (buffer.length % 64 !== 0) throw new Error('flash SHA-1 intermediate input must contain whole blocks')
    for (let offset = 0; offset < buffer.length; offset += 64) this.compress(buffer, offset)
  }

  digest(): Buffer {
    const output = Buffer.allocUnsafe(20)
    output.writeUInt32LE(this.h0, 0)
    output.writeUInt32LE(this.h1, 4)
    output.writeUInt32LE(this.h2, 8)
    output.writeUInt32LE(this.h3, 12)
    output.writeUInt32LE(this.h4, 16)
    return output
  }

  private compress(buffer: Buffer, offset: number): void {
    const words = this.words
    for (let index = 0; index < 16; index++) words[index] = buffer.readUInt32BE(offset + index * 4)
    for (let index = 16; index < 80; index++) {
      words[index] = rotateLeft(words[index - 3]! ^ words[index - 8]! ^ words[index - 14]! ^ words[index - 16]!, 1)
    }
    let a = this.h0
    let b = this.h1
    let c = this.h2
    let d = this.h3
    let e = this.h4
    for (let index = 0; index < 80; index++) {
      let value: number
      let constant: number
      if (index < 20) {
        value = (b & c) | (~b & d)
        constant = 0x5a827999
      } else if (index < 40) {
        value = b ^ c ^ d
        constant = 0x6ed9eba1
      } else if (index < 60) {
        value = (b & c) | (b & d) | (c & d)
        constant = 0x8f1bbcdc
      } else {
        value = b ^ c ^ d
        constant = 0xca62c1d6
      }
      const next = (rotateLeft(a, 5) + value + e + constant + words[index]!) >>> 0
      e = d
      d = c
      c = rotateLeft(b, 30)
      b = a
      a = next
    }
    this.h0 = (this.h0 + a) >>> 0
    this.h1 = (this.h1 + b) >>> 0
    this.h2 = (this.h2 + c) >>> 0
    this.h3 = (this.h3 + d) >>> 0
    this.h4 = (this.h4 + e) >>> 0
  }
}

function rotateLeft(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0
}

async function* verifiedFlashTransferFile(
  source: AsyncIterable<Buffer>,
  expectedSize: number,
  name: string,
): AsyncIterable<Buffer> {
  let size = 0
  for await (const chunk of source) {
    size += chunk.length
    if (size > expectedSize) throw new Error(`flash transfer file exceeds declared size: ${name}`)
    yield chunk
  }
  if (size !== expectedSize) {
    throw new Error(`flash transfer file size mismatch for ${name}: expected ${expectedSize}, received ${size}`)
  }
}

class FramedUploadReader {
  private readonly iterator: AsyncIterator<unknown>
  private buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  private ended = false

  constructor(body: Readable) {
    this.iterator = body[Symbol.asyncIterator]()
  }

  async *media(index: number): AsyncIterable<Buffer> {
    while (true) {
      const header = await this.readExactly(4, `media ${index} frame header`)
      const length = header.readUInt32BE(0)
      if (length === 0) return
      if (length > 1024 * 1024) throw new Error(`media ${index} frame is too large: ${length}`)
      yield await this.readExactly(length, `media ${index} frame body`)
    }
  }

  async finish(): Promise<void> {
    if (this.buffered.length) throw new Error(`framed upload has ${this.buffered.length} trailing bytes`)
    const next = await this.iterator.next()
    if (!next.done && Buffer.byteLength(next.value as Uint8Array)) {
      throw new Error('framed upload has trailing data')
    }
    this.ended = true
  }

  private async readExactly(length: number, description: string): Promise<Buffer> {
    while (this.buffered.length < length && !this.ended) {
      const next = await this.iterator.next()
      if (next.done) {
        this.ended = true
        break
      }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as Uint8Array)
      if (!chunk.length) continue
      this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk
    }
    if (this.buffered.length < length) {
      throw new Error(`incomplete framed upload while reading ${description}`)
    }
    const output = this.buffered.subarray(0, length)
    this.buffered = this.buffered.subarray(length)
    return output
  }
}

interface SendBodyElement {
  type: 'text' | 'media'
  index: number
}

interface SendBody {
  textParts: QQTextPart[]
  media: QQSendMediaSpec[]
  uploadedMedia?: QQPreparedMedia[]
  order?: SendBodyElement[]
}

function normalizeSendBody(manifest: SendManifest): SendBody {
  if (!manifest.parts?.length) {
    const media = manifest.media ?? []
    if (manifest.uploadedMedia && !media.length) {
      // ponytail: some senders attach an uploaded-media marker even to text-only
      // manifests; dropping it is safer than failing a send that has no media.
      manifest = { ...manifest, uploadedMedia: undefined }
    }
    if (manifest.uploadedMedia && manifest.uploadedMedia.length !== media.length) {
      throw new Error('uploaded media count does not match media metadata')
    }
    return {
      textParts: manifest.textParts?.length
        ? manifest.textParts
        : manifest.text ? [{ type: 'text', text: manifest.text }] : [],
      media,
      ...(manifest.uploadedMedia ? { uploadedMedia: manifest.uploadedMedia } : {}),
    }
  }
  const textParts: QQTextPart[] = []
  const media: QQSendMediaSpec[] = []
  const prepared: QQPreparedMedia[] = []
  const order: SendBodyElement[] = []
  for (const part of manifest.parts) {
    if (part.type === 'text') {
      order.push({ type: 'text', index: textParts.length })
      textParts.push({ type: 'text', text: part.text, entities: part.entities })
      continue
    }
    order.push({ type: 'media', index: media.length })
    media.push(part.media)
    if (part.prepared) prepared.push(part.prepared)
  }
  if (prepared.length && prepared.length !== media.length) {
    throw new Error('prepared media parts must cover every media item')
  }
  return { textParts, media, order, ...(prepared.length ? { uploadedMedia: prepared } : {}) }
}

function sendBodyText(body: SendBody): string | undefined {
  return body.textParts.map((part) => part.text).join('') || undefined
}

function directTextParts(part: QQTextPart): DirectMessagePart[] {
  const entities = (part.entities ?? [])
    .filter((entity) => entity.offset >= 0 && entity.length > 0
      && entity.offset + entity.length <= part.text.length)
    .sort((left, right) => left.offset - right.offset)
  if (!entities.length) return part.text ? [{ kind: 'text', text: part.text }] : []
  const parts: DirectMessagePart[] = []
  let offset = 0
  for (const entity of entities) {
    if (entity.offset < offset) continue
    if (entity.offset > offset) parts.push({ kind: 'text', text: part.text.slice(offset, entity.offset) })
    const content = part.text.slice(entity.offset, entity.offset + entity.length)
    if (entity.type === 'mention') {
      parts.push({
        kind: 'mention', text: content,
        userUid: entity.userId, userUin: entity.numericId,
      })
    } else if (entity.type === 'mention-all') {
      parts.push({
        kind: 'mention', text: content,
        userUid: 'all', all: true,
      })
    } else {
      const faceIndex = Number(entity.faceId)
      if (!Number.isInteger(faceIndex) || faceIndex < 0) parts.push({ kind: 'text', text: content })
      else parts.push({ kind: 'face', face: { faceId: faceIndex, faceType: entity.faceType || 1 } })
    }
    offset = entity.offset + entity.length
  }

  if (offset < part.text.length) parts.push({ kind: 'text', text: part.text.slice(offset) })
  return parts
}

async function imageFileDimensions(path: string): Promise<{ width: number, height: number } | undefined> {
  const handle = await openFile(path, 'r')
  try {
    const header = Buffer.alloc(256 * 1024)
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    return encodedImageDimensions(header.subarray(0, bytesRead))
  } finally {
    await handle.close()
  }
}

async function probeRemoteStickerMetadata(url: string): Promise<FavoriteStickerMetadata | undefined> {
  const response = await fetch(url, {
    headers: { range: `bytes=0-${STICKER_METADATA_PROBE_BYTES - 1}` },
    signal: AbortSignal.timeout(STICKER_METADATA_PROBE_TIMEOUT_MS),
  })
  if (!response.ok || !response.body) {
    try { await response.body?.cancel() } catch {}
    return
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let length = 0
  let dimensions: { width: number, height: number } | undefined
  let sniffedMimeType: StickerImageMimeType | undefined
  const headerMimeType = normalizeStickerImageMimeType(response.headers.get('content-type')?.split(';', 1)[0])
  try {
    while (length < STICKER_METADATA_PROBE_BYTES) {
      const chunk = await reader.read()
      if (chunk.done) break
      if (!chunk.value?.length) continue
      const remaining = STICKER_METADATA_PROBE_BYTES - length
      chunks.push(Buffer.from(chunk.value.subarray(0, remaining)))
      length += Math.min(chunk.value.length, remaining)
      const prefix = Buffer.concat(chunks, length)
      dimensions = encodedImageDimensions(prefix)
      sniffedMimeType = sniffStickerBytesMimeType(prefix)
      // PNG 与 APNG 文件头相同，需继续读取直到解析出 acTL 或 IDAT chunk。
      if (dimensions && (sniffedMimeType || (headerMimeType && headerMimeType !== 'image/png'))) break
    }
    if (!dimensions) return
    return {
      ...dimensions,
      mimeType: sniffedMimeType ?? headerMimeType,
      size: remoteStickerSize(response),
    }
  } finally {
    try { await reader.cancel() } catch {}
  }
}

function remoteStickerSize(response: Response): number | undefined {
  const contentRange = response.headers.get('content-range')
  const total = contentRange && /^bytes \d+-\d+\/(\d+)$/i.exec(contentRange)?.[1]
  return numberOrUndefined(total ?? (response.status === 200
    ? response.headers.get('content-length') ?? undefined
    : undefined))
}

function byteLimitTransform(limit: number): Transform {
  let received = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length
      callback(received > limit ? new Error(`voice input exceeds the ${limit} byte limit`) : null, chunk)
    },
  })
}

async function hashFile(path: string, algorithm: string): Promise<string> {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function hashFilePrefix(path: string, algorithm: string, limit: number): Promise<string> {
  const hash = createHash(algorithm)
  if (limit <= 0) return hash.digest('hex')
  for await (const chunk of createReadStream(path, { start: 0, end: limit - 1 })) hash.update(chunk)
  return hash.digest('hex')
}

function mapMedia(record: MsgRecord, element: MsgElement): QQMedia | undefined {
  if (!isMessageChatType(record.chatType)) return
  const base = {
    messageId: record.msgId,
    elementId: element.elementId,
    chatType: record.chatType,
    peerUid: record.peerUid,
  }
  if (element.pttElement) {
    const ptt = element.pttElement
    const filePath = ptt.filePath && existsSync(ptt.filePath) && statSync(ptt.filePath).size > 0
      ? ptt.filePath
      : undefined
    if (!filePath && !element.elementId) return
    const duration = numberOrUndefined(ptt.duration)
    return {
      id: element.elementId || `${record.msgId}:voice`,
      kind: 'file', voice: true, name: ptt.fileName || 'voice.ogg', mimeType: 'audio/ogg',
      size: numberOrUndefined(ptt.fileSize) ?? (filePath ? statSync(filePath).size : undefined),
      duration: duration !== undefined && duration >= 0 ? duration : undefined,
      transcript: ptt.text?.trim() || undefined,
      locator: {
        ...base, kind: 'voice', fileName: ptt.fileName || (filePath ? basename(filePath) : 'voice.silk'), fileSize: ptt.fileSize === undefined ? undefined : String(ptt.fileSize),
        filePath, fileUuid: ptt.fileUuid, md5: normalizeNativeHash(ptt.md5HexStr),
      },
    }
  }
  if (element.picElement) {
    const picture = element.picElement
    const animated = isAnimatedPicture(picture)
    const locator: QQMediaLocator = {
      ...base, kind: 'image', fileName: picture.fileName, fileSize: picture.fileSize,
      filePath: picture.originImageUrl ? undefined : picture.sourcePath,
      fileUuid: picture.fileUuid, fileSubId: picture.fileSubId,
      fileBizId: picture.fileBizId, md5: normalizeNativeHash(picture.md5HexStr),
      originImageUrl: picture.originImageUrl, imageSpec: 0,
    }
    const preview = animated ? undefined : nativeImagePreview(locator, picture)
    return {
      id: element.elementId || `${record.msgId}:image`,
      kind: 'image',
      name: picture.fileName,
      size: numberOrUndefined(picture.fileSize),
      width: picture.picWidth || undefined,
      height: picture.picHeight || undefined,
      mimeType: imageMimeType(picture.fileName, animated),
      preview,
      locator,
    }
  }

  if (element.videoElement) {
    const video = element.videoElement
    const thumbnailPath = [...(video.thumbPath?.values() ?? [])]
      .find((path) => path && existsSync(path) && statSync(path).size > 0)
    const thumbnailSize = thumbnailPath ? statSync(thumbnailPath).size : 0
    const thumbnailWidth = video.thumbWidth || undefined
    const thumbnailHeight = video.thumbHeight || undefined
    return {
      id: element.elementId || `${record.msgId}:video`,
      kind: 'file',
      name: video.fileName,
      mimeType: videoMimeType(video.fileName, video.fileFormat),
      size: numberOrUndefined(video.fileSize),
      width: video.fileWidth || video.thumbWidth || undefined,
      height: video.fileHeight || video.thumbHeight || undefined,
      duration: Number.isFinite(video.fileTime) && video.fileTime >= 0 ? video.fileTime : undefined,
      preview: thumbnailPath && thumbnailWidth && thumbnailHeight ? {
        mimeType: imageMimeType(thumbnailPath, false),
        size: thumbnailSize,
        width: thumbnailWidth,
        height: thumbnailHeight,
        locator: {
          ...base,
          kind: 'image',
          fileName: basename(thumbnailPath),
          fileSize: String(thumbnailSize),
          filePath: thumbnailPath,
          md5: normalizeNativeHash(video.thumbMd5),
        },
      } : undefined,
      locator: {
        ...base, kind: 'file', fileName: video.fileName, fileSize: video.fileSize,
        filePath: video.filePath, fileUuid: video.fileUuid, fileSubId: video.fileSubId,
        fileBizId: video.fileBizId, md5: normalizeNativeHash(video.videoMd5 || video.originVideoMd5),
        videoCodecFormat: video.sourceVideoCodecFormat ?? 0,
      },
    }
  }
  if (element.fileElement) {
    const file = element.fileElement
    return {
      id: element.elementId || `${record.msgId}:file`,
      kind: 'file',
      name: file.fileName,
      size: numberOrUndefined(file.fileSize),
      locator: {
        ...base, kind: 'file', fileName: file.fileName, fileSize: file.fileSize,
        filePath: file.filePath, fileUuid: file.fileUuid, fileSubId: file.fileSubId,
        fileBizId: file.fileBizId, md5: normalizeNativeHash(file.fileMd5),
        sha: normalizeNativeHash(file.fileSha), sha3: normalizeNativeHash(file.fileSha3),
        file10MMd5: normalizeNativeHash(file.file10MMd5),
      },
    }
  }
}

function hasRemoteVoiceIdentity(locator: QQMediaLocator): boolean {
  return Boolean(locator.messageId && locator.elementId)
}

function nativeImagePreview(
  original: QQMediaLocator,
  picture: NonNullable<MsgElement['picElement']>,
): QQMedia['preview'] | undefined {
  if (!original.originImageUrl) return
  const dimensions = scaledImageDimensions(picture.picWidth, picture.picHeight, 1280)
  if (!dimensions) return
  const thumbnailSize = numberOrUndefined(picture.thumbFileSize) ?? 0
  return {
    size: thumbnailSize,
    ...dimensions,
    locator: {
      ...original,
      filePath: undefined,
      fileSize: thumbnailSize > 0 ? String(thumbnailSize) : undefined,
      imageSpec: 720,
    },
  }
}

function scaledImageDimensions(
  width: number,
  height: number,
  maxSide: number,
): { width: number, height: number } | undefined {
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) return
  const scale = Math.min(1, maxSide / Math.max(width, height))
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

function localImageMimeType(path: string): string | undefined {
  let handle: number | undefined
  try {
    handle = openSync(path, 'r')
    const header = Buffer.alloc(16)
    const length = readSync(handle, header, 0, header.length, 0)
    return encodedImageMimeType(header.subarray(0, length))
  } catch {
    return
  } finally {
    if (handle !== undefined) closeSync(handle)
  }
}


function mapSticker(record: MsgRecord, element: MsgElement): QQSticker | undefined {
  const face = element.faceElement
  if (element.elementType === ELEMENT_FACE && face && (face.faceType === 3 || face.faceType === 4)) {
    const faceId = String(face.faceIndex)
    const reference: QQStickerReference = {
      kind: 'sysface', faceId, faceType: face.faceType,
      name: face.faceText || `[QQ表情 ${faceId}]`,
      packId: face.packId, stickerId: face.stickerId,
      sourceType: face.sourceType, stickerType: face.stickerType,
      resultId: face.resultId, imageType: face.imageType,
      animated: true,
    }
    return {
      stickerId: sysFaceStickerId(faceId), title: reference.name,
      format: 'animated', mimeType: 'image/apng',
      width: 240, height: 240, version: 1, reference,
    }
  }
  const market = element.marketFaceElement
  if (element.elementType === ELEMENT_MARKET_FACE && market?.emojiId) {
    const packageId = String(market.emojiPackageId)
    const animated = market.emojiType === 2 || Boolean(market.dynamicFacePath)
    const reference: QQStickerReference = {
      kind: 'market', packageId, stickerId: market.emojiId,
      name: market.faceName?.replace(/^\[|\]$/g, '') || '[表情]', key: market.key ?? '',
      width: positiveInteger(market.imageWidth, 240),
      height: positiveInteger(market.imageHeight, 240),
      animated, staticPath: market.staticFacePath, dynamicPath: market.dynamicFacePath,
    }
    reference.mimeType = marketStickerMimeType(reference, market.emojiType === 2)
    return {
      stickerId: marketStickerId(packageId, market.emojiId), packId: packageId,
      title: reference.name, format: animated ? 'animated' : 'static',
      mimeType: reference.mimeType,
      width: reference.width, height: reference.height, version: 1, reference,
    }
  }
  const picture = element.picElement
  if (!picture || !isStickerPicture(picture)) return
  const media = mapMedia(record, element)
  if (!media) return
  const animated = isAnimatedPicture(picture)
  const resId = picture.md5HexStr || element.elementId || `${record.msgId}:image`
  const reference: QQStickerReference = {
    kind: 'favorite', resId,
    path: picture.sourcePath || [...(picture.thumbPath?.values() ?? [])][0] || '',
    name: picture.fileName || `${resId}.${animated ? 'gif' : 'png'}`,
    md5: picture.md5HexStr || undefined,
    size: numberOrUndefined(picture.fileSize), width: picture.picWidth || undefined,
    height: picture.picHeight || undefined, animated, locator: media.locator,
  }
  const mimeType = reference.path && existsSync(reference.path)
    ? favoriteStickerFileMimeType(reference.path, animated)
    : imageMimeType(picture.fileName, animated)
  reference.mimeType = normalizeStickerImageMimeType(mimeType)
  reference.animated = isAnimatedStickerMimeType(mimeType)
  return {
    stickerId: favoriteStickerId(resId, picture.md5HexStr || undefined), format: reference.animated ? 'animated' : 'static',
    mimeType, width: reference.width,
    height: reference.height, size: reference.size, version: 1, reference,
  }
}

function stickerFromReference(reference: QQStickerReference): QQSticker {
  if (reference.kind === 'sysface') {
    return {
      stickerId: sysFaceStickerId(reference.faceId),
      title: reference.name,
      format: 'animated',
      mimeType: systemFaceMimeType(reference.url ?? '', undefined),
      width: reference.width ?? 240,
      height: reference.height ?? 240,
      version: 1,
      reference,
    }
  }
  if (reference.kind === 'market') {
    return {
      stickerId: marketStickerId(reference.packageId, reference.stickerId),
      packId: reference.packageId,
      title: reference.name,
      format: reference.animated ? 'animated' : 'static',
      mimeType: reference.mimeType ?? marketStickerMimeType(reference),
      width: reference.width,
      height: reference.height,
      version: 1,
      reference,
    }
  }
  return {
    stickerId: favoriteStickerId(reference.resId, reference.md5),
    title: reference.name,
    format: reference.animated ? 'animated' : 'static',
    mimeType: reference.mimeType ?? imageMimeType(reference.name, reference.animated),
    width: reference.width,
    height: reference.height,
    size: reference.size,
    version: 1,
    reference,
  }
}

function mergeKnownSticker(known: QQSticker | undefined, current: QQSticker): QQSticker {
  if (!known || known.reference.kind !== current.reference.kind) return current
  const animated = known.format === 'animated' || current.format === 'animated'
  if (known.reference.kind === 'sysface' && current.reference.kind === 'sysface') {
    const reference: QQStickerReference = {
      ...known.reference,
      ...current.reference,
      name: current.reference.name || known.reference.name,
      packId: current.reference.packId || known.reference.packId,
      stickerId: current.reference.stickerId || known.reference.stickerId,
      sourceType: current.reference.sourceType ?? known.reference.sourceType,
      stickerType: current.reference.stickerType ?? known.reference.stickerType,
      resultId: current.reference.resultId || known.reference.resultId,
      imageType: current.reference.imageType ?? known.reference.imageType,
      width: current.reference.width ?? known.reference.width,
      height: current.reference.height ?? known.reference.height,
      url: current.reference.url || known.reference.url,
      animated: true,
    }
    return {
      ...known,
      ...current,
      title: current.title || known.title,
      format: 'animated',
      mimeType: current.mimeType || known.mimeType,
      width: current.width ?? known.width,
      height: current.height ?? known.height,
      reference,
    }
  }
  if (known.reference.kind === 'market' && current.reference.kind === 'market') {
    const knownMimeType = animatedMarketMimeType(known.reference.mimeType)
      ?? animatedMarketMimeType(known.mimeType)
    const currentMimeType = animatedMarketMimeType(current.reference.mimeType)
      ?? animatedMarketMimeType(current.mimeType)
    const reference: QQStickerReference = {
      ...known.reference,
      ...current.reference,
      name: current.reference.name || known.reference.name,
      key: current.reference.key || known.reference.key,
      animated,
      staticPath: current.reference.staticPath || known.reference.staticPath,
      dynamicPath: current.reference.dynamicPath || known.reference.dynamicPath,
      favoriteResId: current.reference.favoriteResId || known.reference.favoriteResId,
      mimeType: knownMimeType ?? currentMimeType,
    }
    const mimeType = reference.mimeType ?? marketStickerMimeType(reference)
    reference.mimeType = mimeType
    return {
      ...known,
      ...current,
      title: current.title || known.title,
      format: animated ? 'animated' : 'static',
      mimeType,
      reference,
    }
  }
  if (known.reference.kind === 'favorite' && current.reference.kind === 'favorite') {
    const mimeType = known.reference.mimeType ?? normalizeStickerImageMimeType(known.mimeType)
      ?? current.reference.mimeType ?? normalizeStickerImageMimeType(current.mimeType)
      ?? normalizeStickerImageMimeType(imageMimeType(current.reference.name, animated)) ?? 'image/png'
    const reference: QQStickerReference = {
      ...known.reference,
      ...current.reference,
      path: current.reference.path || known.reference.path,
      name: current.reference.name || known.reference.name,
      animated: isAnimatedStickerMimeType(mimeType),
      mimeType,
      url: current.reference.url || known.reference.url,
      locator: current.reference.locator || known.reference.locator,
    }
    return {
      ...known,
      ...current,
      title: current.title || known.title,
      format: reference.animated ? 'animated' : 'static',
      mimeType,
      reference,
    }
  }
  return current
}

function sysFaceStickerId(faceId: string): string {
  return `sysface:${faceId}`
}

function extractRuntimeSysFaces(value: unknown): NativeSysFace[] {
  const objects = collectRuntimeObjects(value)
  const urls = new Map<string, string>()
  for (const object of objects) {
    const faceId = runtimeFaceId(object)
    const url = runtimeFaceUrl(object)
    if (faceId && url) urls.set(faceId, url)
  }

  const faces = new Map<string, NativeSysFace>()
  for (const object of objects) {
    const faceId = runtimeFaceId(object)
    const name = firstNonEmptyString(
      object.describe, object.Describe, object.qDes, object.QDes, object.name, object.Name,
    )
    if (!faceId || !name) continue
    const entry: NativeSysFace = {
      faceId,
      name,
      url: runtimeFaceUrl(object) ?? urls.get(faceId) ?? '',
      aniStickerType: firstFiniteNumber(object.aniStickerType, object.AniStickerType, object.stickerType),
      aniStickerPackId: firstFiniteNumber(object.aniStickerPackId, object.AniStickerPackId, object.packId),
      aniStickerId: firstFiniteNumber(object.aniStickerId, object.AniStickerId, object.stickerId),
      width: firstFiniteNumber(object.animationWidth, object.AniStickerWidth, object.width, object.Width),
      height: firstFiniteNumber(
        object.animationHeigh, object.animationHeight, object.AniStickerHeight, object.height, object.Height,
      ),
    }
    const known = faces.get(faceId)
    faces.set(faceId, known
      ? {
          ...known,
          name: known.name || entry.name,
          url: known.url || entry.url,
          aniStickerType: known.aniStickerType || entry.aniStickerType,
          aniStickerPackId: known.aniStickerPackId || entry.aniStickerPackId,
          aniStickerId: known.aniStickerId || entry.aniStickerId,
          width: known.width || entry.width,
          height: known.height || entry.height,
        }
      : entry)
  }
  return [...faces.values()]
}

function collectRuntimeObjects(value: unknown): Array<Record<string, unknown>> {
  const objects: Array<Record<string, unknown>> = []
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
    } else if (node && typeof node === 'object') {
      const object = node as Record<string, unknown>
      objects.push(object)
      for (const child of Object.values(object)) visit(child)
    }
  }
  visit(value)
  return objects
}

function runtimeFaceId(object: Record<string, unknown>): string | undefined {
  for (const value of [object.emojiId, object.emojiID, object.QSid, object.qSid]) {
    if (typeof value === 'string' && value.length) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  for (const value of [object.faceId, object.FaceId]) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
    if (typeof value === 'string' && /^\d{1,12}$/.test(value)) return value
  }
  return undefined
}

function runtimeFaceUrl(object: Record<string, unknown>): string | undefined {
  for (const nested of [object.downloadBaseEmojiInfo, object.url]) {
    if (!nested || typeof nested !== 'object') continue
    const url = firstNonEmptyString(
      (nested as Record<string, unknown>).baseResDownloadUrl,
      (nested as Record<string, unknown>).advancedResDownloadUrl,
      (nested as Record<string, unknown>).baseUrl,
      (nested as Record<string, unknown>).advUrl,
      (nested as Record<string, unknown>).url,
    )
    if (url) return url
  }
  return firstNonEmptyString(
    object.baseResDownloadUrl, object.advancedResDownloadUrl, object.downloadedBaseUrl,
    object.downloadedAdvanceUrl, object.baseUrl, object.advUrl, object.base_url, object.adv_url,
    typeof object.url === 'string' ? object.url : undefined,
  )
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.length > 0)
}

function firstFiniteNumber(...values: unknown[]): number {
  for (const value of values) {
    const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
    if (Number.isFinite(number)) return number
  }
  return 0
}

/**
 * 根据已知表情 URL 的 `<prefix>/<id>_<base|adv>_<ts>.zip` 批次前缀与时间戳，
 * 推算当前 QQNT 版本未收录的新版系统表情 CDN 地址。
 */
function faceResourceProbeUrls(
  faceId: string,
  animated: boolean,
  knownUrls: readonly string[],
): string[] {
  const batches = new Map<string, Set<number>>()
  for (const url of knownUrls) {
    const match = /^(.*\/)\d+_(?:base|adv)_(\d+)\.zip$/i.exec(url)
    if (!match) continue
    const timestamps = batches.get(match[1]!) ?? new Set<number>()
    timestamps.add(Number(match[2]))
    batches.set(match[1]!, timestamps)
  }
  const candidates: string[] = []
  for (const [prefix, timestamps] of batches) {
    const newest = [...timestamps].sort((left, right) => right - left)
      .slice(0, MAX_FACE_RESOURCE_PROBE_TIMESTAMPS)
    for (const timestamp of newest) {
      for (const suffix of animated ? ['adv', 'base'] : ['base', 'adv']) {
        candidates.push(`${prefix}${faceId}_${suffix}_${timestamp}.zip`)
      }
    }
  }
  return candidates
}

function advancedFaceResourceUrl(url: string): string | undefined {
  return /_base_\d+\.zip$/i.test(url) ? url.replace(/_base_(\d+)\.zip$/i, '_adv_$1.zip') : undefined
}

function faceImageMimeType(path: string): {
  mimeType: FaceAssetMimeType
  width?: number
  height?: number
} | undefined {
  let handle: number | undefined
  try {
    handle = openSync(path, 'r')
    const header = Buffer.alloc(FACE_RESOURCE_SNIFF_BYTES)
    const length = readSync(handle, header, 0, header.length, 0)
    return sniffFaceImage(header.subarray(0, length))
  } catch {
    return undefined
  } finally {
    if (handle !== undefined) closeSync(handle)
  }
}

async function localFaceCacheIds(root: string): Promise<string[]> {
  try {
    return (await readdir(root)).filter((entry) => /^\d{1,12}$/.test(entry))
  } catch {
    return []
  }
}

function faceGeometryIsSquare(width: number | undefined, height: number | undefined): boolean {
  if (!width || !height || width <= 0 || height <= 0) return true
  return Math.abs(Math.log(width / height)) < 0.05
}

function faceResponseMimeType(url: string, contentType: string | null | undefined): FaceAssetMimeType {
  const normalized = contentType?.split(';', 1)[0]?.trim().toLowerCase()
  if (normalized === 'image/png' || normalized === 'image/apng'
    || normalized === 'image/gif' || normalized === 'image/webp') return normalized
  if (/\.gif(?:$|[?#])/i.test(url)) return 'image/gif'
  if (/\.webp(?:$|[?#])/i.test(url)) return 'image/webp'
  if (/\.png(?:$|[?#])/i.test(url)) return 'image/png'
  return 'image/apng'
}

function systemFaceMimeType(url: string, contentType: string | null | undefined): string {
  const normalized = contentType?.split(';', 1)[0]?.trim().toLowerCase()
  if (normalized?.startsWith('image/') || normalized === 'application/json') return normalized
  if (/\.gif(?:$|[?#])/i.test(url)) return 'image/gif'
  if (/\.json(?:$|[?#])/i.test(url)) return 'application/json'
  return 'image/apng'
}

function parseRobotUinRanges(value: unknown): Array<{ min: bigint, max: bigint }> {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const record = entry as Record<string, unknown>
    const min = uinBigInt(record.minUin ?? record.min ?? record.beginUin ?? record.startUin)
    const max = uinBigInt(record.maxUin ?? record.max ?? record.endUin)
    return min !== undefined && max !== undefined && min <= max ? [{ min, max }] : []
  })
}

function uinBigInt(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value)
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return BigInt(value.trim())
  return undefined
}

function debugJson(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === 'bigint') return item.toString()
      if (item instanceof Map) return Object.fromEntries(item)
      return item
    }) ?? String(value)
  } catch {
    return String(value)
  }
}

function mapMember(info: MemberInfo): MemberPage['members'][number] {
  return {
    user: {
      id: info.uid,
      numericId: info.uin,
      name: info.nick || info.remark || info.uin,
      alias: info.cardName || undefined,
      avatar: /^\d+$/.test(info.uin) ? qlogoAvatarMedia(info.uid, info.uin) : undefined,
      ...(info.isRobot === true ? { bot: true as const } : {}),
    },
    role: info.role === MEMBER_OWNER ? 'owner' : info.role === MEMBER_ADMIN ? 'administrator' : 'member',
  }
}

function mergeNativeMemberPages(primary: NativeMemberPage, callback: NativeMemberPage): NativeMemberPage {
  const ids = new Map<string, { uid: string, index: number }>()
  for (const id of primary.ids) ids.set(id.uid, id)
  for (const id of callback.ids) ids.set(id.uid, id)
  const infos = new Map(primary.infos)
  for (const [uid, info] of callback.infos) infos.set(uid, info)
  return {
    ids: [...ids.values()],
    infos,
    finish: callback.finish,
  }
}

function mapMemberRole(role?: number): MemberPage['members'][number]['role'] | undefined {
  if (role === MEMBER_OWNER) return 'owner'
  if (role === MEMBER_ADMIN) return 'administrator'
  if (role === 2) return 'member'
  return undefined
}

function voiceTranscript(message: QQMessage | undefined): string | undefined {
  if (!message) return undefined
  const transcript = message.parts
    .filter((part): part is Extract<QQMessage['parts'][number], { type: 'media' }> =>
      part.type === 'media' && Boolean(part.media.voice))
    .map((part) => part.media.transcript?.trim() || '')
    .find(Boolean)
  return transcript || undefined
}

function isNativeFailureResult(value: unknown): value is { result: number, errMsg?: string } {
  if (!value || typeof value !== 'object') return false
  const result = (value as { result?: unknown }).result
  return typeof result === 'number' && result !== 0
}

function parseCursor(value?: string): number {
  const parsed = Number(value ?? 0)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function parseGroupFileCursor(cursor: string | undefined): number {
  if (!cursor) return 0
  if (!/^\d+$/.test(cursor)) throw new Error('invalid QQ group file cursor')
  const value = Number(cursor)
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid QQ group file cursor')
  return value
}

/** 将 QQNT 可能以二进制字符串形式返回的哈希统一转为小写 hex（避免含 NUL 或孤立 UTF-16 代理项导致 JSONB 写入报错）。 */
export function normalizeNativeHash(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  if (value.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(value)) return value.toLowerCase()
  const latin1 = /^[\u0000-\u00ff]*$/.test(value)
  return Buffer.from(value, latin1 ? 'latin1' : 'utf8').toString('hex')
}

function safeNonNegativeNumber(value: string | number): number {
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0
}

function numberOrUndefined(value?: string | number): number | undefined {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && value! > 0 ? value! : fallback
}

function faceCatalogCanvasGeometry(entry: {
  AniStickerWidth?: unknown, AniStickerHeight?: unknown,
  AnimationWidth?: unknown, AnimationHeigh?: unknown,
  width?: unknown, height?: unknown,
}): { width: number, height: number } | undefined {
  const width = faceSizeNumber(entry.AniStickerWidth ?? entry.AnimationWidth ?? entry.width)
  const height = faceSizeNumber(entry.AniStickerHeight ?? entry.AnimationHeigh ?? entry.height)
  return width && height ? { width, height } : undefined
}

function faceSizeNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number(value) : value
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

function marketStickerId(packageId: string, stickerId: string): string {
  return `market:${packageId}:${stickerId}`
}

function parseMarketStickerId(value: string): { packageId: string, stickerId: string } | undefined {
  if (!value.startsWith('market:')) return
  const separator = value.indexOf(':', 'market:'.length)
  if (separator < 0) return
  return { packageId: value.slice('market:'.length, separator), stickerId: value.slice(separator + 1) }
}

/**
 * QQ 收藏表情的稳定身份按内容（md5）取值。
 *
 * 同一条收藏在「收藏列表」里带的是 `resId`（`<uin>_0_0_0_<MD5>_0_0`，中间那段就是文件 md5），
 * 而消息元素里只有 `md5`；两边必须落到同一个 sticker id，否则同一个表情会派生两个 document id
 * （消息里一个、贴纸包/最近使用里另一个），客户端「最近使用」就会出现看着一样的重复项，
 * 且消息里那个 id 依赖内存别名缓存才能解析。因此 md5 既可以从 `resId` 里直接取出来，也不依赖
 * QQ 是否另外给了 `md5` 字段；两者都没有时才回退到原样的 `resId`。
 */
function favoriteStickerId(resId: string, md5?: string): string {
  return `favorite:${favoriteContentKey(resId, md5) ?? resId}`
}

/** 收藏表情的内容（md5）形态：优先用显式 md5，否则从 `resId` 中间那段取。 */
function favoriteContentKey(resId: string, md5?: string): string | undefined {
  const explicit = md5?.trim().toLowerCase()
  if (explicit) return explicit
  const embedded = resId.split('_').find((segment) => /^[0-9a-f]{32}$/i.test(segment))
  return embedded?.toLowerCase()
}

/** 收藏表情的历史 `resId` 形态与内容（md5）形态都要能解析到同一条收藏。 */
function matchesFavoriteStickerId(sticker: QQSticker, wanted: string): boolean {
  const key = wanted.toLowerCase()
  if (sticker.stickerId.toLowerCase().slice('favorite:'.length) === key) return true
  const reference = sticker.reference
  if (reference.kind !== 'favorite') return false
  if (reference.resId && reference.resId.toLowerCase() === key) return true
  return favoriteContentKey(reference.resId, reference.md5) === key
}

function parseFavoriteStickerId(value: string): string | undefined {
  return value.startsWith('favorite:') && value.length > 'favorite:'.length
    ? value.slice('favorite:'.length)
    : undefined
}

function favoritePackVersion(stickers: QQSticker[]): number {
  let hash = 0x811c9dc5
  for (const sticker of stickers) {
    const value = `${sticker.stickerId}:${sticker.version ?? 0}\u0000`
    for (let index = 0; index < value.length; index++) {
      hash ^= value.charCodeAt(index)
      hash = Math.imul(hash, 0x01000193)
    }
  }
  return hash >>> 0
}

type PendingStickerExpectation =
  | { kind: 'sysface', faceId: number }
  | { kind: 'market', packageId: number, emojiId: string }
  | { kind: 'favorite', md5?: string, fileUuid?: string }

/** 一条待确认发送的内容期望：文本、内联系统表情、媒体种类/名字/UUID/MD5、或表情包精确身份。 */
interface PendingSendExpectation {
  expectedText?: string
  expectedPlainText?: string
  expectedFaceIds?: number[]
  expectedMediaKind?: 'image' | 'video' | 'file' | 'voice' | 'sticker'
  expectedMediaName?: string
  expectedFileUuid?: string
  expectedMediaMd5?: string
  expectedSticker?: PendingStickerExpectation
}

function normalizeLineBreaks(value: string): string {
  return value.replace(/\r\n?/g, '\n')
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function buildPendingTextExpectation(
  content: SendBody,
): Pick<PendingSendExpectation, 'expectedText' | 'expectedPlainText' | 'expectedFaceIds'> {
  const text = sendBodyText(content)
  if (text === undefined) return {}
  let hasInlineFace = false
  let plainText = ''
  const faceIds: number[] = []
  for (const part of content.textParts) {
    const entities = (part.entities ?? [])
      .filter((entity) => entity.offset >= 0 && entity.length > 0
        && entity.offset + entity.length <= part.text.length)
      .sort((left, right) => left.offset - right.offset)
    let offset = 0
    for (const entity of entities) {
      if (entity.offset < offset) continue
      if (entity.offset > offset) plainText += part.text.slice(offset, entity.offset)
      const slice = part.text.slice(entity.offset, entity.offset + entity.length)
      if (entity.type === 'qq-face') {
        const faceIndex = Number(entity.faceId)
        if (Number.isInteger(faceIndex) && faceIndex >= 0) {
          hasInlineFace = true
          faceIds.push(faceIndex)
        } else {
          plainText += slice
        }
      } else {
        plainText += slice
      }
      offset = entity.offset + entity.length
    }
    if (offset < part.text.length) plainText += part.text.slice(offset)
  }
  if (hasInlineFace) {
    return { expectedPlainText: normalizeLineBreaks(plainText), expectedFaceIds: faceIds }
  }
  return { expectedText: normalizeLineBreaks(text) }
}

function matchesPendingText(record: MsgRecord, expected: PendingSendExpectation): boolean {
  if (expected.expectedFaceIds) {
    const actualPlainText = normalizeLineBreaks(
      (record.elements ?? []).map((element) => element.textElement?.content ?? '').join(''),
    )
    if (actualPlainText !== (expected.expectedPlainText ?? '')) return false
    const actualFaceIds = (record.elements ?? []).flatMap((element) =>
      element.faceElement ? [element.faceElement.faceIndex] : [])
    return actualFaceIds.length === expected.expectedFaceIds.length
      && expected.expectedFaceIds.every((faceId, index) => actualFaceIds[index] === faceId)
  }
  if (expected.expectedText === undefined) return true
  return normalizeLineBreaks(recordTextContent(record)) === expected.expectedText
}

function matchesPendingSequence(
  record: MsgRecord,
  item: { expectedSequence?: string },
): boolean {
  if (!item.expectedSequence) return true
  // `onAddSendMsg` 在 sendStatus=1 时可能携带上一条群消息的 msgSeq，待 sendStatus >= 2 才可信。
  if (record.sendStatus < 2) return true
  if (record.chatType !== CHAT_GROUP && record.chatType !== CHAT_C2C) return true
  if (!record.msgSeq || !/^[1-9]\d*$/.test(record.msgSeq)) return true
  return record.msgSeq === item.expectedSequence
}

function matchesPendingMedia(record: MsgRecord, expected: PendingSendExpectation): boolean {
  if (!expected.expectedMediaKind) return true
  return record.elements.some((element) => mediaElementMatches(element, expected))
}

function mediaElementMatches(
  element: MsgElement,
  expected: PendingSendExpectation,
): boolean {
  const kind = expected.expectedMediaKind!
  if (!matchesElementKind(element, kind)) return false
  if (kind === 'sticker' && expected.expectedSticker) {
    return stickerElementMatches(element, expected.expectedSticker)
  }
  const actualMd5s = elementMediaMd5s(element, kind)
  if (expected.expectedMediaMd5 && actualMd5s.length > 0 && !actualMd5s.includes(expected.expectedMediaMd5)) {
    return false
  }
  // 群文件重名时 QQ 改的是落地名，UUID 命中可直接指认；若回包未保留上传 UUID 则继续按文件名匹配。
  if (kind === 'file') {
    if (expected.expectedFileUuid && element.fileElement?.fileUuid === expected.expectedFileUuid) return true
  } else {
    const actualFileUuid = elementFileUuid(element, kind)
    if (expected.expectedFileUuid && actualFileUuid && actualFileUuid !== expected.expectedFileUuid) {
      return false
    }
  }
  if (expected.expectedMediaName === undefined || kind === 'image') return true
  const candidates = [
    element.fileElement?.fileName,
    element.picElement?.fileName,
    element.videoElement?.fileName,
    element.pttElement?.fileName,
  ]
  return candidates.some((candidate) => typeof candidate === 'string'
    && isSameOrRenamedFile(candidate, expected.expectedMediaName!))
}

function stickerElementMatches(
  element: MsgElement,
  expected: PendingStickerExpectation,
): boolean {
  if (expected.kind === 'sysface') {
    return Boolean(element.faceElement && element.faceElement.faceIndex === expected.faceId)
  }
  if (expected.kind === 'market') {
    return Boolean(
      element.marketFaceElement
      && element.marketFaceElement.emojiPackageId === expected.packageId
      && element.marketFaceElement.emojiId === expected.emojiId,
    )
  }
  const picture = element.picElement
  if (!picture || !isStickerPicture(picture)) return false
  if (expected.fileUuid && picture.fileUuid && picture.fileUuid !== expected.fileUuid) return false
  const actualMd5s = [picture.md5HexStr, picture.originImageMd5].flatMap((value) => {
    const normalized = normalizeNativeHash(value)
    return normalized ? [normalized] : []
  })
  if (expected.md5 && actualMd5s.length > 0 && !actualMd5s.includes(expected.md5)) return false
  return true
}

function elementFileUuid(
  element: MsgElement,
  kind: 'image' | 'video' | 'file' | 'voice' | 'sticker',
): string | undefined {
  if (kind === 'file') return element.fileElement?.fileUuid || undefined
  if (kind === 'video') return element.videoElement?.fileUuid || undefined
  if (kind === 'voice') return element.pttElement?.fileUuid || undefined
  if (kind === 'image') return element.picElement?.fileUuid || undefined
  return undefined
}

function elementMediaMd5s(
  element: MsgElement,
  kind: 'image' | 'video' | 'file' | 'voice' | 'sticker',
): string[] {
  const raw = kind === 'file'
    ? [element.fileElement?.fileMd5]
    : kind === 'video'
      ? [element.videoElement?.videoMd5, element.videoElement?.originVideoMd5]
      : kind === 'voice'
        ? [element.pttElement?.md5HexStr]
        : kind === 'image'
          ? [element.picElement?.md5HexStr, element.picElement?.originImageMd5]
          : []
  return raw.flatMap((value) => {
    const normalized = normalizeNativeHash(value)
    return normalized ? [normalized] : []
  })
}

/** QQ 群文件遇到重名会把新文件保存成 `名字.1`（继续重名仍是 `.1`）。 */
function isSameOrRenamedFile(actual: string, expected: string): boolean {
  if (actual === expected) return true
  if (!actual.startsWith(expected)) return false
  return /^(?:\.\d{1,3}|\(\d{1,3}\))$/.test(actual.slice(expected.length))
}

function matchesElementKind(
  element: MsgElement, kind: 'image' | 'video' | 'file' | 'voice' | 'sticker',
): boolean {
  if (kind === 'voice') return Boolean(element.pttElement)
  if (kind === 'video') return Boolean(element.videoElement)
  if (kind === 'file') return Boolean(element.fileElement)
  if (kind === 'sticker') {
    return ( Boolean(element.marketFaceElement)
      ||
      Boolean(
        element.faceElement && (element.faceElement.faceType === 3 || element.faceElement.faceType === 4),
      )
      || Boolean(element.picElement && isStickerPicture(element.picElement))
    )
  }
  return Boolean(element.picElement)
}

function animatedMarketMimeType(value: string | undefined): 'image/gif' | 'image/apng' | undefined {
  return value === 'image/gif' || value === 'image/apng' ? value : undefined
}

function imageMimeType(path: string, animated: boolean): string {
  const extension = extname(path).toLowerCase()
  if (extension === '.gif') return 'image/gif'
  if (animated) return 'image/apng'
  if (extension === '.webp') return 'image/webp'
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg'
  if (extension === '.bmp') return 'image/bmp'
  return 'image/png'
}

function marketStickerMimeType(
  reference: Extract<QQStickerReference, { kind: 'market' }>,
  apngHint = false,
): 'image/gif' | 'image/apng' | 'image/png' {
  if (!reference.animated) return 'image/png'
  const sniffed = sniffMarketStickerMimeType(reference)
  if (sniffed) return sniffed
  const path = reference.dynamicPath || reference.staticPath
  const pathHint = encryptedImageMimeType(path ?? '', true)
  if (pathHint === 'image/gif' || pathHint === 'image/apng') return pathHint
  if (reference.mimeType === 'image/gif' || reference.mimeType === 'image/apng') return reference.mimeType
  return apngHint ? 'image/apng' : 'image/gif'
}

function normalizeStickerImageMimeType(value: unknown): StickerImageMimeType | undefined {
  return value === 'image/gif' || value === 'image/apng' || value === 'image/png'
    || value === 'image/jpeg' || value === 'image/webp' || value === 'image/bmp'
    ? value
    : undefined
}

function isAnimatedStickerMimeType(value: string): boolean {
  return value === 'image/gif' || value === 'image/apng'
}

function favoriteStickerFileMimeType(path: string, animated: boolean): StickerImageMimeType {
  return sniffStickerFileMimeType(path, false, animated)
    ?? normalizeStickerImageMimeType(imageMimeType(path, animated))
    ?? 'image/png'
}

function sniffMarketStickerMimeType(
  reference: Extract<QQStickerReference, { kind: 'market' }>,
): 'image/gif' | 'image/apng' | undefined {
  if (!reference.animated || !reference.dynamicPath || !existsSync(reference.dynamicPath)) return
  const detected = stickerFileMimeType(reference.dynamicPath, true, true)
  return detected === 'image/gif' || detected === 'image/apng' ? detected : undefined
}

function stickerFileMimeType(
  path: string,
  encrypted: boolean,
  animated: boolean,
): 'image/gif' | 'image/apng' | 'image/png' {
  const signature = sniffStickerFileMimeType(path, encrypted, animated)
  if (signature === 'image/gif' || signature === 'image/apng' || signature === 'image/png') return signature
  const hinted = encryptedImageMimeType(path, animated)
  return hinted === 'image/gif' || hinted === 'image/apng' ? hinted : 'image/png'
}

function sniffStickerFileMimeType(
  path: string,
  encrypted: boolean,
  animated: boolean,
): StickerImageMimeType | undefined {
  const signature = readStickerSignature(path, encrypted)
  return signature ? sniffStickerBytesMimeType(signature) : undefined
}

const STICKER_MIME_SNIFF_BYTES = 64 * 1024

function sniffStickerBytesMimeType(bytes: Uint8Array): StickerImageMimeType | undefined {
  if (bytes.length >= 6) {
    const gif = ascii(bytes, 0, 6)
    if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif'
  }
  if (isPngSignature(bytes)) return sniffPngMimeType(bytes)
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'image/webp'
  if (bytes.length >= 2 && ascii(bytes, 0, 2) === 'BM') return 'image/bmp'
  return undefined
}

function stickerMimeNeedsMoreBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return true
  return isPngSignature(bytes) && sniffPngMimeType(bytes) === undefined
}

function isPngSignature(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && Buffer.from(bytes.subarray(0, 8)).equals(
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  )
}

function sniffPngMimeType(bytes: Uint8Array): 'image/apng' | 'image/png' | undefined {
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = readU32BE(bytes, offset)
    const type = ascii(bytes, offset + 4, 4)
    if (type === 'acTL') return 'image/apng'
    if (type === 'IDAT' || type === 'IEND') return 'image/png'
    if (!Number.isSafeInteger(length) || length > STICKER_MIME_SNIFF_BYTES) return undefined
    const chunkEnd = offset + 12 + length
    if (chunkEnd > bytes.length) return undefined
    offset = chunkEnd
  }
  return undefined
}

function encryptedImageMimeType(path: string, animated: boolean): string {
  return imageMimeType(path.replace(/\.(?:encrypt|encrypted)$/i, ''), animated)
}

function readStickerSignature(path: string, encrypted: boolean): Buffer | undefined {
  let descriptor: number | undefined
  try {
    descriptor = openSync(path, 'r')
    const bytes = Buffer.alloc(STICKER_MIME_SNIFF_BYTES)
    const length = readSync(descriptor, bytes, 0, bytes.length, 0)
    if (length < 6) return bytes.subarray(0, length)
    if (encrypted) {
      for (let index = 0; index < length; index++) {
        if (index % 50 < 20) bytes[index] = ~bytes[index]!
      }
    }
    return bytes.subarray(0, length)
  } catch {
    return
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

function isPathInside(root: string, candidate: string): boolean {
  const path = relative(resolve(root), resolve(candidate))
  return path !== '' && path !== '..' && !path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
    && !isAbsolute(path)
}

function videoMimeType(path: string, format?: number): string {
  const byFormat: Record<number, string> = {
    1: 'video/x-msvideo', 2: 'video/mp4', 3: 'video/x-ms-wmv', 4: 'video/x-matroska',
    5: 'application/vnd.rn-realmedia-vbr', 6: 'application/vnd.rn-realmedia',
    7: 'video/x-ms-asf', 8: 'video/quicktime', 9: 'video/mod', 10: 'video/mp2t', 11: 'video/mp2t',
  }
  if (format && byFormat[format]) return byFormat[format]
  const extension = extname(path).toLowerCase()
  if (extension === '.avi') return 'video/x-msvideo'
  if (extension === '.wmv') return 'video/x-ms-wmv'
  if (extension === '.mkv') return 'video/x-matroska'
  if (extension === '.mov') return 'video/quicktime'
  if (extension === '.ts' || extension === '.mts') return 'video/mp2t'
  if (extension === '.webm') return 'video/webm'
  return 'video/mp4'
}

function fileVideoMimeType(path: string): string | undefined {
  const extension = extname(path).toLowerCase()
  if (extension === '.mp4' || extension === '.m4v' || extension === '.f4v') return 'video/mp4'
  if (extension === '.avi') return 'video/x-msvideo'
  if (extension === '.wmv') return 'video/x-ms-wmv'
  if (extension === '.mkv') return 'video/x-matroska'
  if (extension === '.mov') return 'video/quicktime'
  if (extension === '.ts' || extension === '.mts' || extension === '.m2ts') return 'video/mp2t'
  if (extension === '.webm') return 'video/webm'
  if (extension === '.mpeg' || extension === '.mpg' || extension === '.mpe') return 'video/mpeg'
  if (extension === '.ogv') return 'video/ogg'
  if (extension === '.3gp') return 'video/3gpp'
  if (extension === '.3g2') return 'video/3gpp2'
  if (extension === '.flv') return 'video/x-flv'
  if (extension === '.asf') return 'video/x-ms-asf'
  if (extension === '.mod') return 'video/mod'
}

function isAnimatedPicture(
  picture: NonNullable<MsgElement['picElement']>,
): boolean {
  return ( [2000, 2001].includes(picture.picType ?? 0) || /\.(?:gif|apng)$/i.test(picture.fileName)
  )
}

function isStickerPicture(picture: NonNullable<MsgElement['picElement']>): boolean {
  // picSubType 0（普通图片）与 5（空间图片）按普通照片展示，其余子类型及动图均按表情包处理。
  const subtype = picture.picSubType ?? 0
  return isAnimatedPicture(picture) || (subtype !== 0 && subtype !== 5)
}

function fileStream(path: string, encrypted: boolean): Readable {
  if (!encrypted) return createReadStream(path)
  return Readable.from((async function* () {
    let position = 0
    for await (const source of createReadStream(path)) {
      const chunk = Buffer.from(source)
      for (let index = 0; index < chunk.length; index++, position++) {
        if (position % 50 < 20) chunk[index] = ~chunk[index]!
      }
      yield chunk
    }
  })())
}

function safeExtension(name: string): string {
  const extension = extname(basename(name)).replace(/[^.a-zA-Z0-9]/g, '')
  return extension.slice(0, 16)
}

function encodeMemberCursor(value: { uid: string, index: number } | undefined, scene: string): string | undefined {
  return value ? Buffer.from(JSON.stringify({ ...value, scene })).toString('base64url') : undefined
}

function decodeMemberCursor(value?: string): { uid: string, index: number, scene?: string } {
  if (!value) return { uid: '', index: 0 }
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString()) as {
      uid?: unknown
      index?: unknown
      scene?: unknown
    }
    return {
      uid: typeof parsed.uid === 'string' ? parsed.uid : '',
      index: typeof parsed.index === 'number' ? parsed.index : 0,
      scene: typeof parsed.scene === 'string' ? parsed.scene : undefined,
    }
  } catch {
    throw new Error('invalid member cursor')
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function waitForAvatarPath(resolvePath: () => string, timeoutMs = 3_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let filePath = resolvePath()
  while ((!filePath || !existsSync(filePath)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    filePath = resolvePath()
  }
  return filePath
}

async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++
      results[index] = await map(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()))
  return results
}

function makeAVSDKListener(
  Constructor: (new (handlers: Record<string, (...args: never[]) => unknown>) => unknown) | undefined,
  handle: (callback: string, args: unknown[]) => void,
): unknown {
  const handlers = new Proxy(
    {} as Record<string, (...args: never[]) => unknown>, {
    get(target, property) {
      if (typeof property !== 'string') return undefined
      return (target[property] ??= (...args: unknown[]) => {
        try {
          handle(property, args)
        } catch {
          log('error', 'native AVSDK callback handling failed')
        }
  })
    },
    },
  )
  return Constructor ? new Constructor(handlers) : handlers
}

function parseAVSDKInvite(
  args: unknown[], config: InitSessionConfig, secret: Buffer,
): AVSDKInviteParseResult {
  const invite = args[0]
  if (!isPlainAVSDKOwnDataObject(invite)) return { ok: false, reason: 'invalid-object' }
  const relationId = ownAVSDKDataProperty(invite, 'relation_id')
  if (typeof relationId !== 'string') return { ok: false, reason: 'invalid-relation' }
  const inviteType = ownAVSDKDataProperty(invite, 'invite_type')
  if (!isSafeSignedInt32(inviteType)) return { ok: false, reason: 'invalid-invite-type' }
  const fromUid = ownAVSDKDataProperty(invite, 'from_uid')
  if (typeof fromUid !== 'string') return { ok: false, reason: 'invalid-from-uid' }
  const action = args[1]
  if (!isSafeSignedInt32(action)) return { ok: false, reason: 'invalid-arg1' }
  const argument = args[2]
  if (typeof argument !== 'string') return { ok: false, reason: 'invalid-arg2' }
  const relationBytes = callSignalStringBytes(
    relationId, CALL_SIGNAL_RELATION_ID_MAX_BYTES,
    1,
  )
  if (!relationBytes || !isASCIIDigits(relationBytes)) return { ok: false, reason: 'invalid-relation' }
  const fromUidBytes = callSignalStringBytes(
    fromUid, CALL_SIGNAL_FROM_UID_MAX_BYTES,
    0,
  )
  if (!fromUidBytes) return { ok: false, reason: 'invalid-from-uid' }
  const argumentBytes = callSignalStringBytes(
    argument, CALL_SIGNAL_ARGUMENT_MAX_BYTES, 0,
    false,
  )
  if (!argumentBytes) return { ok: false, reason: 'invalid-arg2' }
  const selfUidBytes = callSignalStringBytes(
    config.selfUid, CALL_SIGNAL_FROM_UID_MAX_BYTES,
    1,
  )
  const selfUinBytes = callSignalStringBytes(
    config.selfUin, CALL_SIGNAL_RELATION_ID_MAX_BYTES,
    1,
  )
  if (!selfUidBytes || !selfUinBytes || !isASCIIDigits(selfUinBytes)) throw new Error('call signal crypto failed')
  try {
    const digest = createHmac('sha256', secret)
      .update(CALL_SIGNAL_TUPLE_DOMAIN)
      .update(u32be(CALL_SIGNAL_TUPLE_VERSION))
      .update(lengthFrame(selfUidBytes))
      .update(lengthFrame(selfUinBytes))
      .update(lengthFrame(relationBytes))
      .update(i32be(inviteType))
      .update(lengthFrame(fromUidBytes))
      .update(i32be(action))
      .update(lengthFrame(argumentBytes))
      .digest()
    return {
      ok: true,
      invite: {
        relationId, fromUid, inviteType, action, media: inviteType === 1 ? 'voice' : 'unknown',
        fingerprint: digest.toString('base64url'), fingerprintDigest: digest,
      },
    }
  } catch {
    throw new Error('call signal crypto failed')
  }
}

function isPlainAVSDKObject(value: object): boolean {
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
  } catch {
    return false
  }
}

function isAVSDKProxy(value: unknown): boolean {
  try { return types.isProxy(value)
  } catch {
  return true
  }
}

function isAVSDKPrimitive(value: unknown): boolean {
  return value === null || (typeof value !== 'object' && typeof value !== 'function')
}

function isPlainAVSDKOwnDataObject(value: unknown): value is object {
  if (!value || typeof value !== 'object' || isAVSDKProxy(value)) return false
  return isPlainAVSDKObject(value)
}

function ownAVSDKDataProperty(value: object, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor && 'value' in descriptor ? descriptor.value : undefined
  } catch {
    return undefined
  }
}

function callSignalActionKind(value: unknown): Extract<CallSignalJob['kind'], 'accept' | 'refuse' | 'logout'> | undefined {
  const bytes = asUint8Array(value)
  if (!bytes) return undefined
  if (hasCompleteASCIIToken(bytes, AVSDK_ACCEPT_INVITE_BYTES)) return 'accept'
  if (hasCompleteASCIIToken(bytes, AVSDK_REFUSE_INVITE_BYTES)) return 'refuse'
  if (hasCompleteASCIIToken(bytes, AVSDK_LOG_OUT_BYTES)) return 'logout'
  return undefined
}

function hasDestroyReason(value: unknown): boolean {
  return hasAVSDKPrimitiveDataProperty(value, 'destroyReason')
}

function hasAVSDKPrimitiveDataProperty(value: unknown, key: string): boolean {
  if (!isPlainAVSDKOwnDataObject(value)) return false
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return Boolean(descriptor && 'value' in descriptor && isAVSDKPrimitive(descriptor.value))
  } catch {
    return false
  }
}

function asUint8Array(value: unknown): Uint8Array | undefined {
  if (isAVSDKProxy(value)) return undefined
  if (types.isAnyArrayBuffer(value)) return new Uint8Array(value)
  if (!ArrayBuffer.isView(value)) return undefined
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
}

function callSignalStringBytes(
  value: string, maxBytes: number, minBytes: number, rejectNul = true,
): Buffer | undefined {
  if (value.length > maxBytes) return undefined
  const destination = new Uint8Array(maxBytes)
  const { read, written } = new TextEncoder().encodeInto(value, destination)
  if (
    read !== value.length || written < minBytes || written > maxBytes ||
    (rejectNul && value.includes('\0')) ||
    !isWellFormedUTF16(value)
  ) return undefined
  return Buffer.from(destination.buffer, destination.byteOffset, written)
}

function isWellFormedUTF16(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      if (
        ++index >= value.length ||
        value.charCodeAt(index) < 0xdc00 || value.charCodeAt(index) > 0xdfff
      ) return false
    } else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}

function isSafeSignedInt32(value: unknown): value is number {
  return ( typeof value === 'number' && Number.isSafeInteger(value) && value >= -0x8000_0000 && value <= 0x7fff_ffff
  )
}

function isASCIIDigits(value: Uint8Array): boolean {
  return value.byteLength > 0 && value.every((byte) => byte >= 48 && byte <= 57)
}

function lengthFrame(value: Buffer): Buffer {
  return Buffer.concat([u32be(value.byteLength), value])
}

function u32be(value: number): Buffer {
  const frame = Buffer.allocUnsafe(4)
  frame.writeUInt32BE(value)
  return frame
}

function i32be(value: number): Buffer {
  const frame = Buffer.allocUnsafe(4)
  frame.writeInt32BE(value)
  return frame
}

function u64be(value: bigint): Buffer {
  const frame = Buffer.allocUnsafe(8)
  frame.writeBigUInt64BE(value)
  return frame
}

function hasCompleteASCIIToken(bytes: Uint8Array, needle: Buffer): boolean {
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, CALL_SIGNAL_ACTION_SCAN_BYTES))
  for (let offset = source.indexOf(needle); offset >= 0; offset = source.indexOf(needle, offset + 1)) {
    const before = offset > 0 ? source[offset - 1] : undefined
    const after = bytes[offset + needle.length]
    if (!isASCIITokenByte(before) && !isASCIITokenByte(after)) return true
  }
  return false
}

function isASCIITokenByte(value: number | undefined): boolean {
  return ( value !== undefined &&
    ((value >= 48 && value <= 57) ||
      (value >= 65 && value <= 90) ||
      (value >= 97 && value <= 122) || value === 46 || value === 95)
  )
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isNativeRequestId(value: unknown): value is string | number {
  return nonEmptyString(value) || (typeof value === 'number' && Number.isFinite(value))
}

function opaqueRequestId(kind: QQRequestKind, ...parts: unknown[]): string {
  const canonical = JSON.stringify([kind, parts])
  return `request:${createHash('sha256').update('qqnt-request-id-v1\0').update(canonical).digest('base64url')}`
}

function groupRequestPageFingerprint(doubt: boolean, value: unknown): string | undefined {
  const payload = Array.isArray(value) ? { notifies: value } : value
  if (!payload || typeof payload !== 'object') return undefined
  const { nextStartSeq, notifies } = payload as { nextStartSeq?: unknown, notifies?: unknown }
  if (!Array.isArray(notifies)) return undefined
  const notifiesFingerprint = notifies.map((notify) => {
    if (!notify || typeof notify !== 'object') return null
    const item = notify as GroupNotify
    return {
      seq: item.seq,
      type: item.type,
      status: item.status,
      groupCode: item.group?.groupCode,
      userUid: item.user1?.uid,
    }
  })
  return createHash('sha256')
    .update(JSON.stringify({ doubt, nextStartSeq: isNativeRequestId(nextStartSeq) ? String(nextStartSeq) : '', notifies: notifiesFingerprint }))
    .digest('base64url')
}

function encodeRequestCursor(scope: QQRequestKind | 'all', afterId: string, secret: Buffer | undefined): string {
  if (!secret) throw new QQRequestCursorError()
  const payload = Buffer.from(JSON.stringify({ v: 1, scope, afterId })).toString('base64url')
  const signature = createHmac('sha256', secret).update(payload).digest('base64url')
  return `${payload}.${signature}`
}

function decodeRequestCursor(
  cursor: string | undefined,
  scope: QQRequestKind | 'all',
  secret: Buffer | undefined,
): string | undefined {
  if (cursor === undefined) return undefined
  if (!secret || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(cursor)) throw new QQRequestCursorError()
  const [payload, signature] = cursor.split('.')
  const expected = createHmac('sha256', secret).update(payload).digest()
  let supplied: Buffer
  let decoded: unknown
  try {
    supplied = Buffer.from(signature, 'base64url')
    const payloadBytes = Buffer.from(payload, 'base64url')
    if (supplied.toString('base64url') !== signature || payloadBytes.toString('base64url') !== payload) {
      throw new QQRequestCursorError()
    }
    decoded = JSON.parse(payloadBytes.toString('utf8'))
  } catch {
    throw new QQRequestCursorError()
  }
  if (!supplied.length || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new QQRequestCursorError()
  }
  if (!decoded || typeof decoded !== 'object') throw new QQRequestCursorError()
  const value = decoded as { v?: unknown, scope?: unknown, afterId?: unknown }
  if (value.v !== 1 || value.scope !== scope || typeof value.afterId !== 'string' || !value.afterId) {
    throw new QQRequestCursorError()
  }
  return value.afterId
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function assertNativeRequestSuccess(method: string, result: unknown): void {
  if (!result || typeof result !== 'object') return
  const value = result as { result?: unknown, errCode?: unknown, errMsg?: unknown }
  const code = typeof value.result === 'number' ? value.result : value.errCode
  if (typeof code === 'number' && code !== 0) {
    throw new Error(`${method}: ${typeof value.errMsg === 'string' ? value.errMsg : 'native request failed'} (${code})`)
  }
}

function assertNativeRequestResolutionSuccess(method: string, result: unknown): void {
  if (!result || typeof result !== 'object') return
  const value = result as { result?: unknown, errCode?: unknown, errMsg?: unknown }
  const code = typeof value.result === 'number' ? value.result : value.errCode
  if (typeof code === 'number' && code !== 0) {
    throw new QQRequestResolutionError(
      method,
      code,
      typeof value.errMsg === 'string' ? value.errMsg : 'native request failed',
    )
  }
}

export interface QQGroupBulletinContent {
  type: number
  text?: string
  picUrl?: string
}

export interface QQGroupBulletinFeed {
  feedsId: string
  feedsType: number
  fromUid: string
  createTime: number
  modifyTime: number
  feedsFlag: number
  contents: QQGroupBulletinContent[]
  text: string
}

export interface QQGroupBulletin {
  groupCode: string
  lastModifyTime?: number
  unreadNum?: number
  feeds: QQGroupBulletinFeed[]
}

export interface QQGroupJoinOption {
  /** 1 任何人可进，2 管理员审批，3 禁止加群，4 回答问题，5 回答问题且管理员审批。 */
  addOption: number
  question: string
  answer: string
}

interface GroupDetailInfoV2Request {
  groupCode: string
  filter: Record<string, number | string | Record<string, unknown>>
  modifyInfo: Record<string, unknown>
}

/**
 * `modifyGroupDetailInfoV2` 要求传完整结构：只有 `filter` 里置 1 的字段才会被 `modifyInfo` 覆盖，
 * 其余字段留空即可（原生层按位读取，缺字段会读越界）。
 */
function createGroupDetailInfoV2Request(groupCode: string): GroupDetailInfoV2Request {
  return {
    groupCode,
    filter: {
      noCodeFingerOpenFlag: 0,
      noFingerOpenFlag: 0,
      groupName: 0,
      classExt: 0,
      classText: 0,
      fingerMemo: 0,
      richFingerMemo: 0,
      tagRecord: 0,
      groupGeoInfo: { ownerUid: 0, setTime: 0, cityId: 0, longitude: 0, latitude: 0, geoContent: 0, poiId: 0 },
      groupExtAdminNum: 0,
      flag: 0,
      groupMemo: 0,
      groupAioSkinUrl: 0,
      groupBoardSkinUrl: 0,
      groupCoverSkinUrl: 0,
      groupGrade: 0,
      activeMemberNum: 0,
      certificationType: 0,
      certificationText: 0,
      groupNewGuideLines: { enabled: 0, content: 0 },
      groupFace: 0,
      addOption: 0,
      shutUpTime: 0,
      groupTypeFlag: 0,
      appPrivilegeFlag: 0,
      appPrivilegeMask: 0,
      groupExtOnly: { tribeId: 0, moneyForAddGroup: 0 },
      groupSecLevel: 0,
      groupSecLevelInfo: 0,
      subscriptionUin: 0,
      subscriptionUid: '',
      allowMemberInvite: 0,
      groupQuestion: 0,
      groupAnswer: 0,
      groupFlagExt3: 0,
      groupFlagExt3Mask: 0,
      groupOpenAppid: 0,
      rootId: 0,
      msgLimitFrequency: 0,
      hlGuildAppid: 0,
      hlGuildSubType: 0,
      hlGuildOrgId: 0,
      groupFlagExt4: 0,
      groupFlagExt4Mask: 0,
      groupSchoolInfo: { location: 0, grade: 0, school: 0 },
      groupCardPrefix: { introduction: 0, rptPrefix: 0 },
      allianceId: 0,
      groupFlagPro1: 0,
      groupFlagPro1Mask: 0,
    },
    modifyInfo: {
      noCodeFingerOpenFlag: 0,
      noFingerOpenFlag: 0,
      groupName: '',
      classExt: 0,
      classText: '',
      fingerMemo: '',
      richFingerMemo: '',
      tagRecord: [],
      groupGeoInfo: { ownerUid: '', SetTime: 0, CityId: 0, Longitude: '', Latitude: '', GeoContent: '', poiId: '' },
      groupExtAdminNum: 0,
      flag: 0,
      groupMemo: '',
      groupAioSkinUrl: '',
      groupBoardSkinUrl: '',
      groupCoverSkinUrl: '',
      groupGrade: 0,
      activeMemberNum: 0,
      certificationType: 0,
      certificationText: '',
      groupNewGuideLines: { enabled: false, content: '' },
      groupFace: 0,
      addOption: 0,
      shutUpTime: 0,
      groupTypeFlag: 0,
      appPrivilegeFlag: 0,
      appPrivilegeMask: 0,
      groupExtOnly: { tribeId: 0, moneyForAddGroup: 0 },
      groupSecLevel: 0,
      groupSecLevelInfo: 0,
      subscriptionUin: '',
      subscriptionUid: '',
      allowMemberInvite: 0,
      groupQuestion: '',
      groupAnswer: '',
      groupFlagExt3: 0,
      groupFlagExt3Mask: 0,
      groupOpenAppid: 0,
      rootId: 0,
      msgLimitFrequency: 0,
      hlGuildAppid: 0,
      hlGuildSubType: 0,
      hlGuildOrgId: 0,
      groupFlagExt4: 0,
      groupFlagExt4Mask: 0,
      groupSchoolInfo: { location: '', grade: 0, school: '' },
      groupCardPrefix: { introduction: '', rptPrefix: '' },
      allianceId: 0,
      groupFlagPro1: 0,
      groupFlagPro1Mask: 0,
    },
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

function numberField(value: unknown): number {
  return typeof value === 'number' ? value : Number(value) || 0
}

function normalizeGroupBulletin(groupCode: string, value: unknown): QQGroupBulletin {
  const record = recordOf(value)
  const records = Array.isArray(record?.feedsRecords) ? record.feedsRecords : []
  const feeds: QQGroupBulletinFeed[] = []
  for (const entry of records) {
    const feed = recordOf(entry)
    const message = recordOf(feed?.feedsMsg)
    const rawContents = Array.isArray(message?.feedsContents) ? message.feedsContents : []
    const contents: QQGroupBulletinContent[] = []
    for (const item of rawContents) {
      const content = recordOf(item)
      if (!content) continue
      contents.push({
        type: numberField(content.contentType),
        text: typeof content.contentValue === 'string' ? content.contentValue : undefined,
        picUrl: typeof content.picUrl === 'string' ? content.picUrl : undefined,
      })
    }
    feeds.push({
      feedsId: typeof feed?.feedsId === 'string' ? feed.feedsId : '',
      feedsType: numberField(feed?.feedsType),
      fromUid: typeof feed?.fromUid === 'string' ? feed.fromUid : '',
      createTime: numberField(feed?.createTime),
      modifyTime: numberField(feed?.modifyTime),
      feedsFlag: numberField(feed?.feedsFlag),
      contents,
      text: contents.map((content) => content.text ?? '').filter(Boolean).join('\n'),
    })
  }
  return {
    groupCode,
    lastModifyTime: typeof record?.lastModifyTime === 'number' ? record.lastModifyTime : undefined,
    unreadNum: typeof record?.unreadNum === 'number' ? record.unreadNum : undefined,
    feeds,
  }
}

/** 维护开关：开启后允许 /v1/debug/* 直接调用内核方法，并缓存原生回调参数。 */
export function debugKernelEnabled(): boolean {
  return process.env.QQNT_BRIDGE_DEBUG_KERNEL === '1'
}

export interface DebugKernelEvent {
  seq: number
  listener: string
  event: string
  args: unknown[]
}

const DEBUG_EVENT_LIMIT = 200
let debugEventSequence = 0
const debugEvents: DebugKernelEvent[] = []

export function debugKernelEvents(): DebugKernelEvent[] {
  return [...debugEvents]
}

export function clearDebugKernelEvents(): void {
  debugEvents.splice(0)
}

function recordDebugKernelEvent(listener: string, event: string, args: unknown[]): void {
  if (!debugKernelEnabled()) return
  debugEvents.push({ seq: ++debugEventSequence, listener, event, args: toDebugJson(args) })
  if (debugEvents.length > DEBUG_EVENT_LIMIT) debugEvents.splice(0, debugEvents.length - DEBUG_EVENT_LIMIT)
}

/** 把内核对象转成可 JSON 化的结构（Map/Set/TypedArray/BigInt 都要处理）。 */
function toDebugJson(value: unknown, depth = 0): unknown {
  if (depth > 14) return '<depth limit>'
  if (value === null || value === undefined) return value
  const type = typeof value
  if (type === 'string') return (value as string).length > 20000 ? `${(value as string).slice(0, 20000)}<truncated>` : value
  if (type === 'number' || type === 'boolean') return value
  if (type === 'bigint') return `${value as bigint}n`
  if (type === 'function') return '<function>'
  if (value instanceof Map) {
    return { '<map>': [...value.entries()].map(([key, item]) => [toDebugJson(key, depth + 1), toDebugJson(item, depth + 1)]) }
  }
  if (value instanceof Set) return { '<set>': [...value.values()].map((item) => toDebugJson(item, depth + 1)) }
  if (ArrayBuffer.isView(value)) return { '<bytes>': Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') }
  if (value instanceof ArrayBuffer) return { '<bytes>': Buffer.from(value).toString('base64') }
  if (Array.isArray(value)) return value.map((item) => toDebugJson(item, depth + 1))
  const record: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) record[key] = toDebugJson(item, depth + 1)
  return record
}

function makeListener(
  name: string,
  Constructor: (new (handlers: Record<string, (...args: never[]) => unknown>) => unknown) | undefined,
  handlers: Record<string, (...args: never[]) => unknown>,
): unknown {
  // QQNT 6.9.96 导出 listener 包装类构造函数，6.9.98 起不再导出而直接接受普通回调对象。
  const rawPushDiagnostics = process.env.QQNT_BRIDGE_LOG_RAW_PUSH === '1'
  let rawPushCount = 0
  const protectedHandlers = Object.fromEntries(Object.entries(handlers).map(([event, handler]) => [event, (...args: unknown[]) => {
    recordDebugKernelEvent(name, event, args)
    if (event === 'onRecvS2CMsg') {
      rawPushCount++
      if (rawPushDiagnostics && (rawPushCount <= 3 || rawPushCount % 1000 === 0)) {
        log('info', `native raw push callback count=${rawPushCount} argc=${args.length} ${summarizeCallbackArgs(args)}`)
      }
    } else if (event === 'onMsgInfoListUpdate') {
      if (process.env.QQNT_BRIDGE_LOG_MSG_INFO_UPDATES === '1') {
        log('info', `native callback listener=${name} event=${event} ${summarizeCallbackArgs(args)}`)
      }
    } else {
      log('info', `native callback listener=${name} event=${event} ${summarizeCallbackArgs(args)}`)
    }
    try {
      const result = (handler as (...values: unknown[]) => unknown)(...args)
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch((error) => log('error', `native callback rejected listener=${name} event=${event}`, error))
      }
      return result
    } catch (error) {
      log('error', `native callback failed listener=${name} event=${event}`, error)
      return undefined
    }
  }])) as Record<string, (...args: never[]) => unknown>
  return Constructor ? new Constructor(protectedHandlers) : protectedHandlers
}

function normalizeMessageRecords(value: MsgRecord[] | { msgList?: MsgRecord[] } | null | undefined): MsgRecord[] {
  if (Array.isArray(value)) return value
  return value?.msgList ?? []
}

function normalizeSingleMessageRecord(value: MsgRecord | { msgRecord?: MsgRecord } | null | undefined): MsgRecord[] {
  if (!value) return []
  if ('msgId' in value) return [value]
  return value.msgRecord ? [value.msgRecord] : []
}

function recordTextContent(record: MsgRecord): string {
  return (record.elements ?? []).map((element) =>
    element.textElement?.content
    ?? element.faceElement?.faceText
    ?? '').join('')
}

function isRecalledRecord(record: MsgRecord): boolean {
  return ( record.elements?.some((element) => element.grayTipElement?.revokeElement) ?? false
  )
}

/** `msgSeq` 是 QQ 的发送顺序，只有整数才能当排序键。 */
function messageSequenceOrder(value: string | undefined): bigint | undefined {
  return value && /^\d+$/.test(value) ? BigInt(value) : undefined
}

/**
 * 把合并转发的条目按 QQ 发送顺序排好。
 *
 * QQ 的聊天记录是发送顺序，而调用方给的 id 顺序来自客户端看到的顺序——客户端
 * 可能因为并发发送、本地状态把它弄乱。拿不到 `msgSeq` 的条目留在原位，其余条目
 * 按 seq 升序填回这些位置。
 */
function orderMergedForwardIds(
  ids: readonly string[],
  byId: ReadonlyMap<string, MsgRecord>,
): string[] {
  const entries = ids.map((msgId, index) => ({
    msgId,
    index,
    order: messageSequenceOrder(byId.get(msgId)?.msgSeq),
  }))
  const sequenced = entries
    .filter((entry) => entry.order !== undefined)
    .sort((left, right) => {
      if (left.order === right.order) return left.index - right.index
      return left.order! < right.order! ? -1 : 1
    })
  if (sequenced.length < 2) return [...ids]
  let cursor = 0
  return entries.map((entry) => entry.order === undefined ? entry.msgId : sequenced[cursor++]!.msgId)
}

function hasUsableMessagePeer(record: MsgRecord): boolean {
  const peerUid = record.peerUid.trim()
  return peerUid !== '' && peerUid !== '0'
}

function multiForwardTitle(element: NonNullable<MsgElement['multiForwardMsgElement']>): string {
  const xmlTitle = element.xmlContent?.match(/<title\b[^>]*>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))<\/title>/i)
  const title = decodeXmlText(xmlTitle?.[1] ?? xmlTitle?.[2] ?? '').trim()
  if (title) return title
  const fileName = element.fileName?.trim()
  if (fileName && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(fileName)) return fileName
  return '聊天记录'
}

function multiForwardPreview(
  element: NonNullable<MsgElement['multiForwardMsgElement']>,
): string | undefined {
  const summaries = [...(element.xmlContent ?? '')
    .matchAll(/<summary\b[^>]*>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))<\/summary>/gi)]
    .map((match) => normalizeMultiForwardPreview(match[1] ?? match[2] ?? ''))
    .filter(Boolean)
  // `<summary>` 通常为卡片底部文案（“查看N条转发消息”），实际预览行位于标题之后的 `<title>` 节点中。
  const titles = [...(element.xmlContent ?? '')
    .matchAll(/<title\b([^>]*)>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))<\/title>/gi)]
    .map((match) => ({
      size: /\bsize\s*=\s*"(\d+)"/i.exec(match[1] ?? '')?.[1],
      text: normalizeMultiForwardPreview(match[2] ?? match[3] ?? ''),
    }))
    .filter((title) => title.text)
  const header = titles.findIndex((title) => title.size === '34')
  const lines = titles.filter((_title, index) => index !== (header < 0 ? 0 : header))
    .map((title) => title.text)
  const detailed = [...lines, ...summaries].filter((line) => !isGenericMultiForwardSummary(line))
  return [...new Set(detailed)].join('\n') || undefined
}

export function isGenericMultiForwardSummary(value: string): boolean {
  const compact = value.replace(/\s+/g, '')
  return /^(?:点击)?查看(?:[xX×\d]+条)?(?:消息的)?(?:合并)?转发(?:消息)?$/.test(compact)
    || /^(?:共)?[xX×\d]+条消息的合并转发$/.test(compact)
    || /^(?:\[?聊天记录\]?|合并转发)$/.test(compact)
}

function normalizeMultiForwardPreview(value: string): string {
  return decodeXmlText(value.replace(/<br\s*\/?\s*>/gi, '\n').replace(/<[^>]+>/g, ' '))
    .split(/\r?\n/)
    .map((line) => line.replace(/[\t ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

function decodeXmlText(text: string): string {
  return text.replace(
    /&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (entity, code: string) => {
    if (code[0] === '#') {
      const value = code[1]?.toLowerCase() === 'x'
        ? Number.parseInt(code.slice(2), 16)
        : Number.parseInt(code.slice(1), 10)
      return Number.isFinite(value) ? String.fromCodePoint(value) : entity
    }
    return (
        { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[
          code.toLowerCase()
        ] ?? entity
      )
    },
  )
}

function fallbackElementText(element: MsgElement, selfUid?: string): string {
  if (element.pttElement) {
    const transcript = element.pttElement.text?.trim()
    const duration = numberOrUndefined(element.pttElement.duration)
    return transcript ? `[语音] ${transcript}` : duration !== undefined && duration > 0
      ? `[语音 ${duration}秒]`
      : '[语音]'
  }
  if (element.videoElement) return element.videoElement.fileName
    ? `[视频] ${element.videoElement.fileName}`
    : '[视频]'
  if (element.markdownElement?.content) return element.markdownElement.content
  if (element.arkElement?.bytesData) {
    const summary = structuredContentSummary(element.arkElement.bytesData)
    return summary || '[卡片消息]'
  }
  const xml = element.structLongMsgElement?.xmlContent || element.structMsgElement?.xmlContent
  if (xml) return xmlText(xml) || '[结构化消息]'
  if (element.giphyElement) return '[GIF]'
  if (element.walletElement) return element.walletElement.name || '[红包/转账]'
  if (element.liveGiftElement) {
    const count = element.liveGiftElement.kUInt64GiftNum
    return `[礼物] ${element.liveGiftElement.kStrGiftName}${count ? ` ×${count}` : ''}`
  }
  if (element.textGiftElement) return `[礼物] ${element.textGiftElement.giftName}`
  if (element.calendarElement) {
    return ( [element.calendarElement.summary, element.calendarElement.msg]
        .filter(Boolean)
        .join(' ')
      || '[日程]'
    )
  }
  if (element.avRecordElement) {
    return ( element.avRecordElement.text || (element.avRecordElement.time
      ? `[通话 ${element.avRecordElement.time}]` : '[通话]')
    )
  }
  if (element.faceBubbleElement) {
    return ( element.faceBubbleElement.content || element.faceBubbleElement.faceSummary
      || element.faceBubbleElement.oldVersionStr || '[互动表情]'
    )
  }
  if (element.shareLocationElement) return element.shareLocationElement.text || '[位置]'
  if (element.tofuRecordElement) {
    const text = [element.tofuRecordElement.descriptionContent, ...(element.tofuRecordElement.contentlist ?? [])]
      .map((item) => item?.title).filter(Boolean).join(' ')
    return text || '[应用消息]'
  }
  if (element.inlineKeyboardElement) {
    const labels = element.inlineKeyboardElement.rows.flatMap((row) => row.buttons.map((button) => button.label))
    return labels.length ? `[按钮] ${labels.join(' / ')}` : '[交互按钮]'
  }
  return `[暂不支持的消息 ${element.elementType}]`
}

interface GrayTipAction {
  text: string
  actorId?: string
  senderId?: string
  join?: {
    members: QQServiceMember[]
    actor?: QQServiceMember
    viaInviteLink?: true
  }
}

function grayTipAction(
  gray: NonNullable<MsgElement['grayTipElement']>,
  selfUid?: string,
  resolveUser: (uid: string) => string | undefined = () => undefined,
): GrayTipAction {
  const json = jsonGrayTipText(gray.jsonGrayTipElement, selfUid, resolveUser)
  const group = groupGrayTipNotice(gray.groupElement, selfUid)
  return {
    text: group.text
    || (gray.buddyElement?.type === 1 ? '你们已成功添加为好友，现在可以开始聊天了。' : '')
    || json.text
    || xmlGrayTipText(gray.xmlElement)
    || gray.feedMsgElement?.content
    || (gray.proclamationElement
      ? gray.proclamationElement.isSetProclamation ? '群公告已更新' : '群公告已取消' : '')
    || (gray.essenceElement
      ? gray.essenceElement.isSetEssence ? '消息已设为精华' : '消息已移出精华' : '')
    || (gray.fileReceiptElement?.fileName ? `[文件回执] ${gray.fileReceiptElement.fileName}` : '')
    || genericGrayTipText(gray)
    || '[系统消息]',
    actorId: json.actorId,
    senderId: group.senderId,
    join: group.join ?? json.join ?? xmlInviteJoin(gray.xmlElement),
  }
}

function jsonGrayTipText(
  gray: { recentAbstract: string, jsonStr: string } | undefined,
  selfUid?: string,
  resolveUser: (uid: string) => string | undefined = () => undefined,
): { text: string, actorId?: string, join?: GrayTipGroupNotice['join'] } {
  if (!gray) return { text: '' }
  try {
    const parsed = JSON.parse(gray.jsonStr) as {
      items?: Array<{ type?: unknown, uid?: unknown, txt?: unknown, nm?: unknown }>
    }
    const items = parsed.items ?? []
    const actorId = items.find((item) => item.type === 'qq' && typeof item.uid === 'string')?.uid as string | undefined
    const text = items.map((item) => {
      if (item.type === 'qq' && typeof item.uid === 'string') {
        return item.uid === selfUid ? '你' : resolveUser(item.uid) || (typeof item.nm === 'string' ? item.nm : '') || item.uid
      }
      return typeof item.txt === 'string' ? item.txt : typeof item.nm === 'string' ? item.nm : ''
    })
      .join('').trim()
    const join = invitedJoin(
      items.filter((item): item is { type: 'qq', uid: string, nm?: unknown } =>
        item.type === 'qq' && typeof item.uid === 'string')
        .map((item) => ({ uid: item.uid, name: typeof item.nm === 'string' && item.nm ? item.nm : undefined })),
      items.map((item) => typeof item.txt === 'string' ? item.txt : '').join(''),
    )
    return { text: text || gray.recentAbstract || structuredContentSummary(gray.jsonStr), actorId, ...(join ? { join } : {}) }
  } catch {
    return { text: gray.recentAbstract || structuredContentSummary(gray.jsonStr) }
  }
}

function genericGrayTipText(gray: NonNullable<MsgElement['grayTipElement']>): string {
  return findStructuredString(gray, new Set([
    'wording', 'content', 'text', 'summary', 'recentabstract', 'tips', 'warningtips', 'message',
    'richcontent', 'senderrichcontent', 'receiverrichcontent', 'postscript', 'friendnick', 'txt', 'nm',
  ]))
}

function xmlGrayTipText(xml?: { content: string, members?: Map<string, string> }): string {
  if (!xml?.content) return ''
  const parts: string[] = []
  for (const match of xml.content.matchAll(/<(qq|nor)\b([^>]*)\/?\s*>/gi)) {
    const attributes = match[2] ?? ''
    if (match[1]?.toLowerCase() === 'qq') {
      const uid = xmlAttribute(attributes, 'uin')
      const display = xml.members?.get(uid) || xmlAttribute(attributes, 'name')
        || xmlAttribute(attributes, 'nick') || xmlAttribute(attributes, 'jp')
      if (display) parts.push(display)
    } else {
      const text = xmlAttribute(attributes, 'txt')
      if (text) parts.push(text)
    }
  }
  return parts.join('').trim() || xmlText(xml.content)
}

function xmlAttribute(attributes: string, name: string): string {
  const match = new RegExp(`\\b${name}=(?:"([^"]*)"|'([^']*)')`, 'i').exec(attributes)
  return decodeXmlText(match?.[1] ?? match?.[2] ?? '')
}

/** 新版 QQ 把邀请入群灰条放进 json/xml 灰条而非 groupElement，按「A 邀请 B 加入了群聊」句式还原结构化入群信息。 */
function invitedJoin(
  qqs: Array<{ uid: string, name?: string }>,
  joinedText: string,
): GrayTipGroupNotice['join'] {
  if (qqs.length !== 2 || !joinedText.includes('邀请') || !joinedText.includes('加入')) return
  const member = (qq: { uid: string, name?: string }): QQServiceMember =>
    ({ id: qq.uid, ...(qq.name ? { name: qq.name } : {}) })
  return { members: [member(qqs[1]!)], actor: member(qqs[0]!) }
}

function xmlInviteJoin(xml?: { content: string, members?: Map<string, string> }): GrayTipGroupNotice['join'] {
  if (!xml?.content) return
  const qqs = [...xml.content.matchAll(/<qq\b([^>]*)\/?\s*>/gi)].map((match) => {
    const attributes = match[1] ?? ''
    const uid = xmlAttribute(attributes, 'uin')
    return {
      uid,
      name: xml.members?.get(uid) || xmlAttribute(attributes, 'name')
        || xmlAttribute(attributes, 'nick') || xmlAttribute(attributes, 'jp') || undefined,
    }
  }).filter((qq) => !!qq.uid)
  return invitedJoin(qqs, xml.content)
}

interface GrayTipGroupNotice {
  text: string
  senderId?: string
  join?: {
    members: QQServiceMember[]
    actor?: QQServiceMember
    viaInviteLink?: true
  }
}

/** 解析群灰条通知（`groupElement`），`memberAdd.showType` 对应 QQ 原生 `MemberAddShowType` 枚举。 */
function groupGrayTipNotice(
  group: NonNullable<MsgElement['grayTipElement']>['groupElement'],
  selfUid?: string,
): GrayTipGroupNotice {
  if (!group) return { text: '' }
  const name = (member?: { uid: string, name: string }) =>
    member?.uid === selfUid ? '你' : member?.name || member?.uid || ''
  const ref = (member?: { uid: string, name: string }): QQServiceMember | undefined =>
    member?.uid ? { id: member.uid, ...(member.name ? { name: member.name } : {}) } : undefined
  const self = (): QQServiceMember | undefined => selfUid ? { id: selfUid } : undefined
  const roleName = (uid: string, remark: string, nick: string) =>
    uid === selfUid ? '你' : remark || nick || uid
  const joined = (
    members: Array<QQServiceMember | undefined>,
    actor?: QQServiceMember,
    viaInviteLink?: true,
  ): GrayTipGroupNotice['join'] => members.every(Boolean)
    ? { members: members as QQServiceMember[], actor, viaInviteLink }
    : undefined
  if (group.type === 1) {
    const add = group.memberAdd
    if (!add) return { text: '有新成员加入了群聊' }
    if (add.showType === 1) {
      return {
        text: '你加入了群聊。',
        senderId: selfUid,
        join: joined([self()]),
      }
    }
    if (add.showType === 8) return { text: '你已经是群成员了。' }
    if (add.showType === 2 && add.otherAddByOtherQRCode) {
      const { inviter, invited } = add.otherAddByOtherQRCode
      return {
        text: `${name(invited)}通过扫描${name(inviter)}分享的二维码加入了群聊。`,
        senderId: invited.uid,
        join: joined([ref(invited)], ref(inviter), true),
      }
    }
    if (add.showType === 3) {
      const invited = add.otherAddByYourQRCode
      return {
        text: `${name(invited)}通过扫描你分享的二维码加入了群聊。`,
        senderId: invited?.uid,
        join: joined([ref(invited)], self(), true),
      }
    }
    if (add.showType === 4) {
      const inviter = add.youAddByOtherQRCode
      return {
        text: `你通过扫描${name(inviter)}分享的二维码加入了群聊。`,
        senderId: selfUid,
        join: joined([self()], ref(inviter), true),
      }
    }
    if (add.showType === 5 && add.otherInviteOther) {
      const { inviter, invited } = add.otherInviteOther
      return {
        text: `${name(inviter)}邀请${name(invited)}加入了群聊。`,
        senderId: inviter.uid || invited.uid,
        join: joined([ref(invited)], ref(inviter)),
      }
    }
    if (add.showType === 6) {
      const inviter = add.otherInviteYou
      return {
        text: `${name(inviter)}邀请你加入了群聊。`,
        senderId: inviter?.uid,
        join: joined([self()], ref(inviter)),
      }
    }
    if (add.showType === 7) {
      const invited = add.youInviteOther
      return {
        text: `你邀请${name(invited)}加入了群聊。`,
        senderId: selfUid,
        join: joined([ref(invited)], self()),
      }
    }
    if (add.showType !== undefined && add.showType !== 0) {
      return { text: `${name(add.otherAdd) || '有新成员'}加入了群聊。` }
    }
    const invited = ref(add.otherAdd)
    return {
      text: `${name(add.otherAdd) || '有新成员'}加入了群聊。`,
      senderId: invited?.id,
      join: joined([invited]),
    }
  }
  if (group.type === 2) return { text: '该群已被群主解散' }
  if (group.type === 3) return { text: '你已被移出群聊' }
  if (group.type === 4) {
    const members = group.createGroup?.memberInfo.map(name).filter(Boolean).join('、')
    return { text: members ? `你邀请了${members}加入群聊。` : '群聊已创建' }
  }
  if (group.type === 5) {
    const operator = roleName(group.memberUid, group.memberRemark, group.memberNick)
    return { text: `${operator || '管理员'}修改了群名称为“${group.groupName}”` }
  }
  if (group.type === 6) return { text: '你已屏蔽该群聊消息' }
  if (group.type === 7) return { text: '你已取消屏蔽该群聊消息' }
  if (group.type === 8 && group.shutUp) return { text: groupShutUpText(group.shutUp, selfUid) }
  if (group.type === 9) return { text: '由于该群长时间未活跃，已被系统自动回收' }
  if (group.type === 10) return { text: '该群已被群主解散或被删除' }
  return { text: '' }
}

function joinMemberName(join: GrayTipAction['join'], memberId: string): string | undefined {
  if (!join || !memberId) return undefined
  for (const member of [join.actor, ...join.members]) {
    if (member && member.id === memberId && member.name) return member.name
  }
  return undefined
}

function groupShutUpText(
  shutUp: NonNullable<NonNullable<NonNullable<MsgElement['grayTipElement']>['groupElement']>['shutUp']>,
  selfUid?: string,
): string {
  const display = (member: { uid: string, card: string, name: string }) =>
    member.uid === selfUid ? '你' : member.card || member.name || member.uid
  if (!shutUp.member.uid) return `${display(shutUp.admin)}${shutUp.duration === '0' ? '关闭' : '开启'}了全员禁言`
  if (shutUp.duration === '0') return `${display(shutUp.member)}被${display(shutUp.admin)}解除禁言`
  return `${display(shutUp.member)}被${display(shutUp.admin)}禁言${formatDuration(Number(shutUp.duration))}`
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  const parts: string[] = []
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3_600)
  const minutes = Math.floor((seconds % 3_600) / 60)
  const remaining = seconds % 60
  if (days) parts.push(`${days}天`)
  if (hours) parts.push(`${hours}小时`)
  if (minutes) parts.push(`${minutes}分钟`)
  if (remaining) parts.push(`${remaining}秒`)
  return parts.join('')
}

function structuredContentSummary(value: string | undefined): string {
  if (!value) return ''
  try {
    const parsed = JSON.parse(value) as unknown
    const announcement = announcementText(parsed)
    if (announcement) return announcement
    const card = arkCard(parsed)
    if (card) return cardFallbackText(card)
    const preferred = findStructuredString(parsed, new Set([
      'prompt', 'desc', 'description', 'summary', 'title', 'text', 'content', 'brief',
    ]))
    return preferred || ''
  } catch {
    return xmlText(value)
  }
}

/** 解析群公告 Ark 卡片（`com.tencent.mannounce`，`encode: 1` 时标题与正文为 Base64 UTF-8）。 */
function arkAnnouncementText(bytesData: string): string | undefined {
  try {
    return announcementText(JSON.parse(bytesData) as unknown)
  } catch {
    return
  }
}

function announcementText(value: unknown): string | undefined {
  const root = recordValue(value)
  const meta = recordValue(root?.meta)
  if (!root || !meta) return
  const app = stringValue(root.app)
  if (app !== 'com.tencent.mannounce' && !recordValue(meta.mannounce)) return
  const payload = recordValue(meta.mannounce)
    ?? Object.values(meta).map(recordValue).find(Boolean)
  if (!payload) return
  const encoded = payload.encode === 1 || payload.encode === '1'
  const field = (name: string) => {
    const raw = typeof payload[name] === 'string' ? payload[name] as string : ''
    return (encoded ? decodeBase64Text(raw) : raw).replace(/\r\n?/g, '\n').trim()
  }
  const title = field('title') || '群公告'
  const text = field('text')
  return text ? `[${title}]\n${text}` : `[${title}]`
}

function decodeBase64Text(raw: string): string {
  const compact = raw.replace(/\s+/g, '')
  if (!compact || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) return raw
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(compact, 'base64'))
  } catch {
    return raw
  }
}

const archivedArkPayloads = new Set<string>()

function logArkPayload(bytesData: string): void {
  const fingerprint = createHash('md5').update(bytesData).digest('hex')
  if (archivedArkPayloads.has(fingerprint)) return
  archivedArkPayloads.add(fingerprint)
  log('info', `ark card payload ${bytesData}`)
}

function structuredCard(element: MsgElement): QQCard | undefined {
  if (element.arkElement?.bytesData) {
    logArkPayload(element.arkElement.bytesData)
    try {
      const card = arkCard(JSON.parse(element.arkElement.bytesData) as unknown)
      if (card) return card
    } catch {}
  }
  const xml = element.structLongMsgElement?.xmlContent || element.structMsgElement?.xmlContent
  return xml ? xmlCard(xml) : undefined
}

const URL_KEYS = [
  'qqdocurl', 'pcJumpUrl', 'jumpUrl', 'url', 'webUrl', 'shareUrl',
]

function arkCard(value: unknown): QQCard | undefined {
  const root = recordValue(value)
  if (!root) return
  const app = stringValue(root.app)
  const meta = recordValue(root.meta)
  if (!meta) return
  const candidates = Object.entries(meta).flatMap(([key, item]) => {
    const record = recordValue(item)
    return record ? [{ key: key.toLowerCase(), record }] : []
  })
  if (!candidates.length) return

  const miniApp = app === 'com.tencent.miniapp.lua' || app.startsWith('com.tencent.miniapp_')
  const selected = candidates.find(({ key }) => key === 'miniapp')
    ?? candidates.find(({ key }) => key === 'detail_1')
    ?? candidates.find(({ key }) => key === 'news')
    ?? candidates[0]!
  const { key, record } = selected
  const legacyMiniApp = miniApp && key === 'detail_1'
  const source = firstString(record, ['source', 'tag', 'site_name', 'appName'])
    || (legacyMiniApp ? stringValue(record.title) : '')
  const title = (legacyMiniApp ? stringValue(record.desc) : stringValue(record.title))
    || firstString(record, ['name', 'summary', 'desc'])
    || stripCardPrompt(stringValue(root.prompt))
    || source
  if (!title) return
  const description = legacyMiniApp ? '' : firstString(record, ['desc', 'description', 'summary', 'brief', 'address'])
  const url = firstWebUrl(record, URL_KEYS)
    || firstWebUrl(root, ['jumpUrl', 'url'])
  const thumbnailUrl = firstWebUrl(record, [
    'preview', 'previewUrl', 'imageUrl', 'image', 'cover', 'coverUrl', 'icon', 'iconUrl', 'avatar',
  ])
  const kind: QQCard['kind'] = miniApp ? 'mini-app'
    : key.includes('music') ? 'music'
      : key.includes('contact') ? 'contact'
        : key.includes('location') ? 'location'
          : url ? 'link' : 'application'
  const groupInvite = groupInviteFromArk(root, record)
  const location = kind === 'location' ? cardLocation(record) : undefined
  const described = description && groupInvite
    ? `${description}\n群号 ${groupInvite.groupCode}`
    : description
  return compactCard({ kind, title, description: described, source, url, thumbnailUrl, groupInvite, location, raw: root })
}

/** com.tencent.map 位置卡片 meta["Location.Search"] 的 lat/lng 为字符串坐标。 */
function cardLocation(record: Record<string, unknown>): QQLocation | undefined {
  const lat = Number(record.lat)
  const lng = Number(record.lng)
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : undefined
}

/**
 * Parameters of an official "邀请你加入群聊" card (bizsrc=qun.invite). Its only
 * jump target is the mqqapi deep link, whose groupcode/msgseq are exactly what
 * operateSysNotify needs to accept the invitation.
 */
function groupInviteFromArk(
  root: Record<string, unknown>,
  record: Record<string, unknown>,
): QQGroupInvite | undefined {
  if (stringValue(root.bizsrc) !== 'qun.invite') return
  const jump = stringValue(record.jumpUrl)
  const query = new URLSearchParams(jump.slice(jump.indexOf('?') + 1))
  const groupCode = query.get('groupcode') ?? ''
  const msgSeq = query.get('msgseq') ?? ''
  if (!/^\d+$/.test(groupCode) || !/^\d+$/.test(msgSeq)) return
  return { groupCode, msgSeq }
}

function xmlCard(xml: string): QQCard | undefined {
  const title = xmlTagText(xml, ['title'])
  const description = xmlTagText(xml, ['summary', 'desc'])
  const sourceTag = /<source\b([^>]*)>/i.exec(xml)
  const source = sourceTag ? xmlAttribute(sourceTag[1] ?? '', 'name') : ''
  const msg = /<msg\b([^>]*)>/i.exec(xml)
  const msgAttributes = msg?.[1] ?? ''
  const brief = xmlAttribute(msgAttributes, 'brief').replace(/^\[[^\]]+\]\s*/, '')
  const url = firstHttpUrl([
    xmlAttribute(msgAttributes, 'url'), xmlAttribute(msgAttributes, 'actionData'),
    xmlAttribute(msgAttributes, 'actiondata'),
  ])
  const picture = /<(?:picture|img)\b([^>]*)>/i.exec(xml)
  const thumbnailUrl = picture
    ? firstHttpUrl(['cover', 'src', 'url'].map((name) => xmlAttribute(picture[1] ?? '', name)))
    : undefined
  const resolvedTitle = title || brief || source
  if (!resolvedTitle) return
  return compactCard({
    kind: url ? 'link' : 'application', title: resolvedTitle,
    description, source, url, thumbnailUrl,
  })
}

function compactCard(card: QQCard): QQCard {
  return {
    kind: card.kind,
    title: card.title,
    ...(card.description && card.description !== card.title ? { description: card.description } : {}),
    ...(card.source && card.source !== card.title ? { source: card.source } : {}),
    ...(card.url ? { url: card.url } : {}),
    ...(card.thumbnailUrl ? { thumbnailUrl: card.thumbnailUrl } : {}),
    ...(card.groupInvite ? { groupInvite: card.groupInvite } : {}),
    ...(card.location ? { location: card.location } : {}),
    ...(card.raw ? { raw: card.raw } : {}),
  }
}

function cardFallbackText(card: QQCard): string {
  const label = card.kind === 'mini-app' ? '[小程序]' : '[卡片]'
  return [card.source ? `${label} ${card.source}` : label, card.title, card.description, card.url]
    .filter((item, index, values) => item && values.indexOf(item) === index)
    .join('\n')
}

function stripCardPrompt(value: string): string {
  return value.replace(/^\[[^\]]+\]\s*/, '').trim()
}

function firstString(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const found = Object.entries(record).find(([candidate]) => candidate.toLowerCase() === key.toLowerCase())
    const value = stringValue(found?.[1])
    if (value) return value
  }
  return ''
}

function firstWebUrl(record: Record<string, unknown>, keys: string[]): string | undefined {
  return firstHttpUrl(keys.map((key) => firstString(record, [key])))
}

function firstHttpUrl(values: string[]): string | undefined {
  return values.find((value) => /^https?:\/\/\S+$/i.test(value))
}

function xmlTagText(xml: string, tags: string[]): string {
  for (const tag of tags) {
    const match = new RegExp(`<${tag}\\b[^>]*>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))<\\/${tag}>`, 'i').exec(xml)
    const value = decodeXmlText((match?.[1] ?? match?.[2] ?? '').replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ').trim()
    if (value) return value
  }
  return ''
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function findStructuredString(value: unknown, preferredKeys: Set<string>, depth = 0): string {
  if (depth > 5 || value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findStructuredString(item, preferredKeys, depth + 1)
      if (found) return found
    }
    return ''
  }
  if (typeof value !== 'object') return ''
  const entries = Object.entries(value as Record<string, unknown>)
  for (const [key, item] of entries) {
    if (!preferredKeys.has(key.toLowerCase())) continue
    const found = findStructuredString(item, preferredKeys, depth + 1)
    if (found) return found
  }
  for (const [, item] of entries) {
    const found = findStructuredString(item, preferredKeys, depth + 1)
    if (found) return found
  }
  return ''
}

function xmlText(value: string | undefined): string {
  if (!value) return ''
  const attribute = /\b(?:summary|brief|title|desc)=(?:"([^"]+)"|'([^']+)')/i.exec(value)
  const text = attribute?.[1] || attribute?.[2]
    || value.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  return text.replace(/\s+/g, ' ').trim()
}

function summarizeCallbackArgs(args: unknown[]): string {
  const summary = args.map((value) => {
    if (Array.isArray(value)) return `array(${value.length})`
    if (value instanceof Map) return `map(${value.size})`
    if (value && typeof value === 'object') return `object(${Object.keys(value).slice(0, 8).join(',')})`
    return `${typeof value}(${String(value).slice(0, 80)})`
  })
  return `argc=${args.length} args=[${summary.join(';')}]`
}

/**
 * 群邀请等部分分享会伴随一条无任何内容的占位消息（无部件、无服务动作、无回复目标），
 * 投影到客户端只会得到空消息占位符，视为占位消息丢弃。
 */
function isBlankPlaceholderMessage(message: QQMessage): boolean {
  return message.parts.length === 0 && !message.serviceAction && !message.replyToId
    && !(message.reactionContext?.reactions.length)
}

function receivedMessageSummary(conversation: QQConversation, message: QQMessage): string {
  const sender = message.sender?.alias || message.sender?.name || message.sender?.numericId || message.senderId
  const senderId = message.sender?.numericId || message.senderId
  const content = message.parts.length
    ? message.parts.map((part) => part.type === 'text'
      ? JSON.stringify(truncateLogText(part.text))
      : part.type === 'markdown'
        ? `[markdown ${JSON.stringify(truncateLogText(part.content))}]`
        : part.type === 'inline-keyboard'
          ? `[inline-keyboard rows=${part.keyboard.rows.length}]`
      : part.type === 'sticker'
        ? `[sticker id=${JSON.stringify(part.sticker.stickerId)}]`
        : part.type === 'card'
          ? `[card kind=${part.card.kind} title=${JSON.stringify(truncateLogText(part.card.title))}]`
          : part.type === 'multi-forward'
            ? `[multi-forward title=${JSON.stringify(truncateLogText(part.title))}]`
            : `[${part.media.kind === 'image' ? 'image' : 'file'} name=${JSON.stringify(part.media.name || '')} size=${part.media.size ?? '?'}]`)
      .join(' ')
    : '[empty]'
  return `received message conversation=${JSON.stringify(conversation.title)}(${conversation.id}) sender=${JSON.stringify(sender)}(${senderId}) seq=${message.msgSeq ?? ''} id=${message.id} content=${content}`
}

function truncateLogText(value: string, limit = 500): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

function summarizeNativeResult(value: unknown): string {
  if (!value || typeof value !== 'object') return `${typeof value}:${String(value)}`
  const object = value as { result?: unknown, errMsg?: unknown, data?: unknown }
  const data = Array.isArray(object.data) ? `array(${object.data.length})` : typeof object.data
  return `result=${String(object.result ?? '<none>')} err=${JSON.stringify(String(object.errMsg ?? ''))} data=${data}`
}

function safeRemoveListener(service: string, id: string, remove: () => void): void {
  try {
    remove()
    log('info', `native listener removed service=${service} id=${id}`)
  } catch (error) {
    log('error', `native listener removal failed service=${service} id=${id}`, error)
  }
}

function eventSummary(event: QQEvent): string {
  if (event.type === 'message' || event.type === 'message-edit') {
    return `type=${event.type} conversation=${event.conversation.id} title=${JSON.stringify(event.conversation.title)} avatar=${event.conversation.avatar?.id ?? '<none>'} message=${event.message.id} outgoing=${event.message.outgoing}`
  }
  if (event.type === 'message-delete') {
    return `type=message-delete conversation=${event.conversation.id} title=${JSON.stringify(event.conversation.title)} avatar=${event.conversation.avatar?.id ?? '<none>'} messages=${event.messageIds.join(',')}`
  }
  if (event.type === 'request') {
    return `type=request request=${event.request.id} kind=${event.request.kind} status=${event.request.status}`
  }
  if (event.type === 'call-signal') {
    return `type=call-signal version=${event.version} signal=${event.signal} media=${event.media}`
  }
  if (event.type === 'voice-transcript') {
    return `type=voice-transcript conversation=${event.conversation.id} message=${event.messageId} text=${JSON.stringify(truncateLogText(event.transcript))}`
  }
  if (event.type === 'read') {
    return `type=read conversation=${event.conversation.id} upTo=${event.upToMessageId ?? ''} seq=${event.nativeSequence ?? ''} unread=${event.unreadCount}`
  }
  if (event.type === 'conversation-state') {
    return `type=conversation-state conversation=${event.conversation.id} keys=${Object.keys(event.patch).join(',')}`
  }
  if (event.type === 'folders-snapshot') {
    return `type=folders-snapshot count=${event.folders.length}`
  }
  if (event.type === 'block') {
    return `type=block user=${event.userId} blocked=${event.blocked}`
  }
  if (event.type === 'favorite-stickers-changed') {
    return `type=favorite-stickers-changed pack=${event.packId ?? ''}`
  }
  return `type=message-reactions conversation=${event.conversation.id} title=${JSON.stringify(event.conversation.title)} avatar=${event.conversation.avatar?.id ?? '<none>'} message=${event.target.messageId} reactions=${event.context.reactions.length}`
}

function hasAvatarFile(avatar: QQMedia): boolean {
  return Boolean(avatar.locator.filePath && existsSync(avatar.locator.filePath))
}

function normalizeDisplayTitle(title: string | undefined): string | undefined {
  const normalized = title?.trim()
  return normalized && !['undefined', 'null'].includes(normalized.toLowerCase())
    ? normalized
    : undefined
}

function isFallbackTitle(title: string | undefined, peerKey: string): boolean {
  const normalized = normalizeDisplayTitle(title)
  return !normalized || normalized === peerKey
}

function isFallbackUserName(user: { id: string, numericId?: string, name: string }): boolean {
  const name = normalizeDisplayTitle(user.name)
  return !name || name === user.id || name === user.numericId
}

function firstUsefulTitle(
  peerKey: string, ...candidates: Array<string | undefined>
): string {
  for (const candidate of candidates) {
    const title = normalizeDisplayTitle(candidate)
    if (title && title !== peerKey) return title
  }
  return candidates.map(normalizeDisplayTitle).find(Boolean) || peerKey
}

function removePending(
  list: Array<{ pending: ReturnType<typeof deferred<MsgRecord>>, minimumStatus: number }>,
  pending: ReturnType<typeof deferred<MsgRecord>>,
): void {
  const index = list.findIndex((item) => item.pending === pending)
  if (index >= 0) list.splice(index, 1)
}

async function retryTransientInvalidArgument<T>(operation: () => Promise<T>): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      if (!isTransientNativeError(error) || attempt === 9) throw error
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)))
    }
  }
  throw lastError
}

async function retryHistoryCall<T>(operation: () => Promise<T>): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      if (!isTransientNativeError(error) || attempt === 2) throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)))
    }
  }
  throw lastError
}

function isTransientNativeError(error: unknown): boolean {
  const message = String(error)
  return message.includes('Invalid argument') || message.includes('timed out')
}

function isRenderableAvatar(media: QQMedia): boolean {
  const locator = media.locator
  return Boolean(locator.filePath || locator.avatarUrl || locator.avatarUin)
}

function avatarMedia(id: string, filePath?: string): QQMedia {
  const size = filePath ? statSync(filePath).size : undefined
  return {
    id: `avatar:${id}`,
    kind: 'image',
    name: filePath ? basename(filePath) : undefined,
    size,
    locator: {
      messageId: `avatar:${id}`,
      elementId: `avatar:${id}`,
      chatType: id.startsWith('group:') ? 2 : 1,
      peerUid: id.slice(id.indexOf(':') + 1),
      kind: 'image',
      fileName: filePath ? basename(filePath) : `avatar-${id.slice(id.indexOf(':') + 1)}`,
      fileSize: size === undefined ? undefined : String(size),
      filePath,
    },
  }
}

function qlogoAvatarMedia(uid: string, uin: string): QQMedia {
  const id = `user:${uid}`
  return {
    id: `avatar:${id}`,
    kind: 'image',
    name: `${uin}.jpg`,
    mimeType: 'image/jpeg',
    locator: {
      messageId: `avatar:${id}`,
      elementId: `avatar:${id}`,
      chatType: CHAT_C2C,
      peerUid: uid,
      kind: 'image',
      fileName: `${uin}.jpg`,
      avatarUin: uin,
    },
  }
}

function directAvatarMedia(uid: string, url: string, uin?: string): QQMedia {
  const id = `user:${uid}`
  return {
    id: `avatar:${id}`,
    kind: 'image',
    name: uin ? `${uin}.jpg` : `${uid}.jpg`,
    mimeType: 'image/jpeg',
    locator: {
      messageId: `avatar:${id}`,
      elementId: `avatar:${id}`,
      chatType: CHAT_C2C,
      peerUid: uid,
      kind: 'image',
      fileName: uin ? `${uin}.jpg` : `${uid}.jpg`,
      avatarUrl: url,
    },
  }
}

function httpUrl(value: string | undefined): string | undefined {
  if (!value) return
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined
  } catch {
    return
  }
}

function reactionKey(emojiType: string, emojiId: string): string {
  return `${emojiType}:${emojiId}`
}

function systemFaceIdFromReactionKey(reactionKey: string): string | undefined {
  const separator = reactionKey.indexOf(':')
  if (separator <= 0) return undefined
  const id = reactionKey.slice(separator + 1)
  return reactionKey.slice(0, separator) === '1' && id ? id : undefined
}

function splitReactionKey(key: string): [string, string] {
  const separator = key.indexOf(':')
  if (separator <= 0) throw new Error(`invalid QQ reaction key: ${key}`)
  return [key.slice(0, separator), key.slice(separator + 1)]
}

interface ReactionActorOffset {
  reactionKey: string
  cookie: string
}

function encodeReactionActorOffset(offset: ReactionActorOffset): string {
  return Buffer.from(JSON.stringify(offset)).toString('base64url')
}

function decodeReactionActorOffset(value: string | undefined): ReactionActorOffset | undefined {
  if (!value) return
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<ReactionActorOffset>
    if (typeof parsed.reactionKey !== 'string' || !parsed.reactionKey
      || typeof parsed.cookie !== 'string') throw new Error('invalid shape')
    return { reactionKey: parsed.reactionKey, cookie: parsed.cookie }
  } catch {
    throw new Error('invalid reaction actor offset')
  }
}

function cleanFaceName(value?: string): string | undefined {
  const name = value?.replace(/^\//, '').trim()
  return name || undefined
}

function replyTargetId(
  record: MsgRecord,
  reply: NonNullable<MsgElement['replyElement']>,
): string | undefined {
  const direct = directReplyTargetId(reply)
  if (direct) return direct
  // `sourceMsgIdInRecords` 指向嵌套快照记录（其 msgId 可能与外层原消息不同），仅在未携带对应嵌套记录时作为回退使用。
  if (reply.sourceMsgIdInRecords && reply.sourceMsgIdInRecords !== '0'
    && !record.records?.some((item) => item.msgId === reply.sourceMsgIdInRecords)) {
    return reply.sourceMsgIdInRecords
  }
  return undefined
}

function directReplyTargetId(
  reply: NonNullable<MsgElement['replyElement']>,
): string | undefined {
  for (const id of [reply.replayMsgId, reply.replayMsgRootMsgId]) {
    if (id && id !== '0') return id
  }
}

function replyTargetsBySequence(records: readonly MsgRecord[]): Map<string, string> {
  const targets = new Map<string, MsgRecord>()
  for (const record of records) {
    if (!record.msgSeq || !isMessageChatType(record.chatType)) continue
    const key = `${conversationId(record.chatType, record.peerUid)}\u0000${record.msgSeq}`
    const existing = targets.get(key)
    if (!existing || (isServiceMessageRecord(existing) && !isServiceMessageRecord(record))) {
      targets.set(key, record)
    }
  }
  return new Map([...targets].map(([key, record]) => [key, record.msgId]))
}

function selectReplySequenceTarget(
  records: readonly MsgRecord[],
  sequence?: string,
): MsgRecord | undefined {
  const matching = sequence ? records.filter((record) => record.msgSeq === sequence) : [...records]
  return matching.find((record) => !isServiceMessageRecord(record)) ?? matching[0]
}

function isServiceMessageRecord(record: MsgRecord): boolean {
  return record.elements.length === 0 || record.elements.some((element) =>
    Boolean(element.grayTipElement)
    || element.faceElement?.faceType === 5
    || element.elementType === ELEMENT_AV_RECORD)
}

function telegramMessageId(value?: string): number | undefined {
  if (!value || !/^\d+$/.test(value)) return
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 && id <= 0x7fffffff ? id : undefined
}

function isPokeNoticeRecord(record: MsgRecord): boolean {
  return (record.elements ?? []).some((element) =>
    element.faceElement?.faceType === 5
    || String(element.grayTipElement?.jsonGrayTipElement?.busiId ?? '') === POKE_GRAY_TIP_BUSI_ID)
}

function isGrayTipRecord(record: MsgRecord): boolean {
  return record.elements.some((element) => Boolean(element.grayTipElement))
}

function isMultiForwardRecord(record: MsgRecord): boolean {
  return ( isArkMultiForwardRecord(record)
    ||
    record.elements.some(
      (element) =>
      element.elementType === ELEMENT_MULTI_FORWARD &&
        Boolean(element.multiForwardMsgElement),
    )
  )
}

function isArkMultiForwardRecord(record: MsgRecord): boolean {
  return ( record.msgType === 11 && record.subMsgType === 7
    && record.elements.some((element) => Boolean(element.arkElement))
  )
}

function arkMultiForwardTitle(bytesData: string): string {
  try {
    const value = JSON.parse(bytesData) as { prompt?: unknown }
    if (typeof value.prompt === 'string' && value.prompt.trim()) return value.prompt.trim()
  } catch {}
  return '聊天记录'
}

function arkMultiForwardPreview(bytesData: string): string | undefined {
  try {
    const root = recordValue(JSON.parse(bytesData) as unknown)
    const meta = recordValue(root?.meta)
    for (const value of Object.values(meta ?? {})) {
      const detail = recordValue(value)
      const news = detail?.news
      if (!Array.isArray(news)) continue
      const lines = news.map((item) => {
        const record = recordValue(item)
        return record ? firstString(record, ['text', 'summary', 'desc', 'title']) : ''
      }).filter(Boolean)
      if (lines.length) return lines.join('\n')
    }
  } catch {}
  return undefined
}

function pngDimensions(bytes: Uint8Array): { width: number, height: number } | undefined {
  if (bytes.length < 24
    || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  return width > 0 && height > 0 ? { width, height } : undefined
}

function encodedImageDimensions(
  bytes: Uint8Array,
): { width: number, height: number } | undefined {
  return ( pngDimensions(bytes) ?? gifDimensions(bytes) ?? jpegDimensions(bytes) ?? webpDimensions(bytes)
  )
}

function encodedImageMimeType(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes.length >= 6) {
    const signature = ascii(bytes, 0, 6)
    if (signature === 'GIF87a' || signature === 'GIF89a') return 'image/gif'
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    return 'image/webp'
  }
}

function gifDimensions(bytes: Uint8Array): { width: number, height: number } | undefined {
  if (bytes.length < 10) return
  const signature = String.fromCharCode(...bytes.subarray(0, 6))
  if (signature !== 'GIF87a' && signature !== 'GIF89a') return
  return positiveDimensions(readU16LE(bytes, 6), readU16LE(bytes, 8))
}

function jpegDimensions(bytes: Uint8Array): { width: number, height: number } | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return
  let offset = 2
  while (offset + 3 < bytes.length) {
    while (offset < bytes.length && bytes[offset] !== 0xff) offset++
    while (offset < bytes.length && bytes[offset] === 0xff) offset++
    if (offset >= bytes.length) return
    const marker = bytes[offset++]!
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > bytes.length) return
    const length = readU16BE(bytes, offset)
    if (length < 2 || offset + length > bytes.length) return
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return positiveDimensions(readU16BE(bytes, offset + 5), readU16BE(bytes, offset + 3))
    }
    offset += length
  }
}

function webpDimensions(
  bytes: Uint8Array,
): { width: number, height: number } | undefined {
  if (bytes.length < 30 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return
  const chunk = ascii(bytes, 12, 4)
  if (chunk === 'VP8X') return positiveDimensions(readU24LE(bytes, 24) + 1, readU24LE(bytes, 27) + 1)
  if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return positiveDimensions(readU16LE(bytes, 26) & 0x3fff, readU16LE(bytes, 28) & 0x3fff)
  }
  if (chunk === 'VP8L' && bytes[20] === 0x2f) {
    const bits = (bytes[21]! |
        (bytes[22]! << 8) |
        (bytes[23]! << 16) |
        (bytes[24]! << 24)) >>> 0
    return positiveDimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1)
  }
}

function positiveDimensions(width: number, height: number): { width: number, height: number } | undefined {
  return width > 0 && height > 0 ? { width, height } : undefined
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]!
    + bytes[offset + 1]! * 0x100
    + bytes[offset + 2]! * 0x10000
    + bytes[offset + 3]! * 0x1000000) >>> 0
}

function wireHighwayUpload(
  highway: DirectHighwayUpload,
  selfUin: string,
  fileSize: number,
  fileMd5: string,
) {
  return {
    servers: highway.session.servers,
    ticket: highway.session.ticket.toString('base64url'),
    extendInfo: highway.extendInfo.toString('base64url'),
    selfUin,
    commandId: highway.commandId,
    sequenceStart: highway.sequenceStart,
    blockSize: HIGHWAY_BLOCK_SIZE,
    fileSize,
    fileMd5,
  }
}

function imagePicType(name: string): number {
  const extension = name.split('.').at(-1)?.toLowerCase()
  return (
    (
      {
    jpg: 0, jpeg: 1000, png: 1001, webp: 1002, sharpp: 1004,
    bmp: 1005, gif: 2000, apng: 2001,
  } as Record<string, number | undefined>
    )[extension ?? ''] ?? 4
  )
}

function imagePicTypeForMime(mimeType: StickerImageMimeType | undefined, fallbackName: string): number {
  const type = ({
    'image/jpeg': 1000,
    'image/png': 1001,
    'image/webp': 1002,
    'image/bmp': 1005,
    'image/gif': 2000,
    'image/apng': 2001,
  } as Record<StickerImageMimeType, number>)[mimeType ?? 'image/png']
  return mimeType ? type : imagePicType(fallbackName)
}

function favoriteStickerAssetKey(reference: Extract<QQStickerReference, { kind: 'favorite' }>): string {
  return [
    reference.resId,
    reference.url ?? '',
    reference.locator?.messageId ?? '',
    reference.locator?.elementId ?? '',
    reference.locator?.fileUuid ?? '',
  ].join('\u0000')
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length))
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! * 0x100 + bytes[offset + 1]!
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! + bytes[offset + 1]! * 0x100
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return ( bytes[offset]! + bytes[offset + 1]! * 0x100 + bytes[offset + 2]! * 0x10000
  )
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! * 0x1000000 + bytes[offset + 1]! * 0x10000
    + bytes[offset + 2]! * 0x100 + bytes[offset + 3]!
}

function normalizeTimestampSec(raw: string | number | undefined): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) return num === 0 ? 0 : undefined
  return num > 1_000_000_000_000 ? Math.floor(num / 1_000) : Math.floor(num)
}

function parseUnreadFlag(raw: string | number): boolean {
  if (typeof raw === 'number') return raw !== 0
  const trimmed = raw.trim().toLowerCase()
  return trimmed === '1' || trimmed === 'true'
}

function compareDecimalSeq(left: string, right: string): number {
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) {
    const a = BigInt(left)
    const b = BigInt(right)
    return a < b ? -1 : a > b ? 1 : 0
  }
  return left < right ? -1 : left > right ? 1 : 0
}

function extractMsgBoxMentions(
  entries: ContactMsgBoxInfo['listOfSpecificEventTypeInfosInMsgBox'],
): QQUnreadMentions | undefined {
  if (!Array.isArray(entries)) return undefined
  const seqs: string[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    // 1: @me, 2: @all
    if (entry.eventTypeInMsgBox !== 1 && entry.eventTypeInMsgBox !== 2) continue
    for (const info of entry.msgInfos ?? []) {
      if (info?.msgSeq && !seen.has(info.msgSeq)) {
        seen.add(info.msgSeq)
        seqs.push(info.msgSeq)
      }
    }
  }
  return { count: seqs.length, ...(seqs.length ? { messageSequences: seqs } : {}) }
}

function diffConversationState(
  previous: QQConversation | undefined,
  next: QQConversation,
): QQConversationStatePatch | undefined {
  if (!previous) return undefined
  const patch: QQConversationStatePatch = {}
  let changed = false
  if (previous.groupMsgMask !== next.groupMsgMask && next.groupMsgMask !== undefined) {
    patch.groupMsgMask = next.groupMsgMask
    changed = true
  }
  if (previous.muted !== next.muted && next.muted !== undefined) {
    patch.muted = next.muted
    changed = true
  }
  if (previous.pinned !== next.pinned && next.pinned !== undefined) {
    patch.pinned = next.pinned
    patch.pinnedAt = next.pinnedAt
    changed = true
  } else if (next.pinned && previous.pinnedAt !== next.pinnedAt && next.pinnedAt !== undefined) {
    patch.pinned = true
    patch.pinnedAt = next.pinnedAt
    changed = true
  }
  if (previous.unreadMark !== next.unreadMark && next.unreadMark !== undefined) {
    patch.unreadMark = next.unreadMark
    changed = true
  }
  if (next.unreadMentions !== undefined
    && JSON.stringify(previous.unreadMentions ?? null) !== JSON.stringify(next.unreadMentions)) {
    patch.unreadMentions = next.unreadMentions
    changed = true
  }
  if (next.draft !== undefined && JSON.stringify(previous.draft ?? null) !== JSON.stringify(next.draft)) {
    patch.draft = next.draft
    changed = true
  }
  return changed ? patch : undefined
}

function favoriteListDigest(items: readonly CustomEmotionData[]): string {
  const hash = createHash('sha1')
  for (const item of items) {
    hash.update(item.resId ?? '')
    hash.update('\0')
    hash.update(item.md5 ?? '')
    hash.update('\n')
  }
  return hash.digest('hex')
}
