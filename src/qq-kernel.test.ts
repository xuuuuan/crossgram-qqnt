import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { deflateRawSync } from 'node:zlib'
import { Readable } from 'node:stream'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify, types } from 'node:util'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { GroupMsgMask, type ContactMsgBoxInfo, type KernelBuddyService, type KernelGroupService, type KernelModule, type KernelMsgService, type KernelRichMediaService, type KernelRobotService, type KernelSession, type MsgElement, type MsgRecord } from './kernel-types.js'
import type { PacketAddon } from './packet-addon.js'
import { parseConversationId, type QQEvent, type QQStickerReference } from './protocol.js'
import { faceAssetVersion } from './face-asset-bundle.js'
import { isGenericMultiForwardSummary, normalizeNativeHash, QQKernelBridge } from './qq-kernel.js'
import { QQBridgeServer } from './server.js'
import { QQPacketClient } from './packet-client.js'
import {
  HIGHWAY_BLOCK_SIZE, QQMediaUploadRejectedError, type DirectMessagePart,
} from './upload-protocol.js'
import { encodePtt } from './silk-audio.js'
import {
  GroupReactionNotifySchema, HttpConnResponseSchema, ImageMsgInfoBodySchema, ImageMsgInfoSchema,
  ImageUploadRequestSchema, ImageUploadResponseSchema, MentionExtraSchema, OidbEnvelopeSchema,
  PushMessageEnvelopeSchema, SendMessageRequestSchema, SendMessageResponseSchema,
} from './generated/qqnt/packet_pb.js'

const execFileAsync = promisify(execFile)
const avatarFixturePath = process.platform === 'win32' ? process.execPath : '/dev/null'
function groupReactionPushBytes(options: {
  groupUin?: bigint
  messageSequence?: bigint
  operatorUid?: string
  code?: string
  currentCount?: number
  operation?: 1 | 2
} = {}): Uint8Array {
  const notify = toBinary(GroupReactionNotifySchema, create(GroupReactionNotifySchema, {
    groupUin: options.groupUin ?? 1_058_754_719n,
    subType: 35,
    reaction: { data: { data: {
      target: { sequence: options.messageSequence ?? 799_177n },
      data: {
        code: options.code ?? '10068',
        currentCount: options.currentCount ?? 1,
        operatorUid: options.operatorUid ?? 'actor-a',
        operation: options.operation ?? 1,
      },
    } } },
  }))
  return toBinary(PushMessageEnvelopeSchema, create(PushMessageEnvelopeSchema, {
    message: {
      contentHead: { type: 732, subType: 16 },
      body: { msgContent: Uint8Array.from([...new Uint8Array(7), ...notify]) },
    },
  }))
}

function completePng(width: number, height: number, padding = 0): Buffer {
  const bytes = Buffer.alloc(24 + padding + 12)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
    .copy(bytes, bytes.length - 12)
  return bytes
}

function framedUpload(...files: Uint8Array[]): Buffer {
  const chunks: Buffer[] = []
  for (const file of files) {
    const bytes = Buffer.from(file)
    const header = Buffer.alloc(4)
    header.writeUInt32BE(bytes.length)
    chunks.push(header, bytes, Buffer.alloc(4))
  }
  return Buffer.concat(chunks)
}

function packetAddonFixture(): PacketAddon {
  const binding = {
    moduleBase: '0x180000000', profile: 'xref-v1', timeDateStamp: 0x1122_3344,
    sizeOfImage: 0x678000, anchorRva: 0x100, xrefRva: 0x200, functionRva: 0x180,
    converterRva: 0x300, responseRva: 0x400,
  }
  return {
    sendPacket: vi.fn((send, command, payload) => send(command, payload)),
    encodeFetchRkeyRequest: vi.fn(() => ({ command: '', payload: Buffer.alloc(0) })),
    decodeFetchRkeyResponse: vi.fn(() => []),
    encodeFetchSysFacesRequest: vi.fn(() => ({ command: '', payload: Buffer.alloc(0) })),
    decodeFetchSysFacesResponse: vi.fn(() => []),
    encodeVideoDownloadRequest: vi.fn(() => ({ command: '', payload: Buffer.alloc(0) })),
    decodeVideoDownloadResponse: vi.fn(() => ({ url: '', ttlSeconds: 0, createdAt: 0 })),
    encodeGroupFileDownloadRequest: vi.fn(() => ({ command: '', payload: Buffer.alloc(0) })),
    decodeGroupFileDownloadResponse: vi.fn(() => ({ url: '', ttlSeconds: 0, createdAt: 0 })),
    encodePrivateFileDownloadRequest: vi.fn(() => ({ command: '', payload: Buffer.alloc(0) })),
    decodePrivateFileDownloadResponse: vi.fn(() => ({ url: '', ttlSeconds: 0, createdAt: 0 })),
    encodePokeRequest: vi.fn(() => ({ command: 'OidbSvcTrpcTcp.0xed3_1', payload: Buffer.alloc(0) })),
    decodePokeResponse: vi.fn(),
    refreshImageUrl: vi.fn((url) => url),
    probePacketBinding: vi.fn(() => ({
      moduleBase: binding.moduleBase, modulePath: '/qqnt/wrapper.node', profile: 'linux-xref-v1',
      buildId: 'build-id', sha256: 'sha256', nameSlotRva: '0x1', bindingNameRva: '0x2',
      bindingName: 'sendSsoCmdReqByContend', napiCallbackSlotRva: '0x3', napiCallbackRva: '0x4',
      napiCallbackFingerprint: 'fingerprint', responseActionSlotRva: '0x5', responseActionRva: '0x6',
      responseActionFingerprint: 'fingerprint', converterRva: '0x7', converterFingerprint: 'fingerprint',
      resolveActionRva: '0x8', resolveActionFingerprint: 'fingerprint',
    })),
    locateSendBinding: vi.fn(() => binding),
    installSendHook: vi.fn(() => binding),
  }
}

function testProtocolElements(part: DirectMessagePart): MsgElement[] {
  if (part.kind === 'text') return [{
    elementType: 1, elementId: '',
    textElement: { content: part.text, atType: 0, atUid: '', atTinyId: '', atNtUid: '' },
  }]
  if (part.kind === 'mention') return [{
    elementType: 1, elementId: '',
    textElement: {
      content: part.text, atType: 2, atUid: part.userUin ?? '', atTinyId: '', atNtUid: part.userUid,
    },
  }]
  if (part.kind === 'face') return [{
    elementType: 6, elementId: '', faceElement: {
      faceIndex: part.face.faceId, faceText: '[表情]', faceType: part.face.faceType,
      packId: part.face.packId, stickerId: part.face.stickerId,
      sourceType: part.face.sourceType, stickerType: part.face.stickerType,
      resultId: part.face.resultId,
    },
  }]
  if (part.kind === 'market-face') return [{
    elementType: 11, elementId: '', marketFaceElement: {
      itemType: 6, faceInfo: 1, emojiPackageId: part.face.packageId,
      subType: 3, mediaType: 0, imageWidth: part.face.width ?? 300,
      imageHeight: part.face.height ?? 300, faceName: part.face.name,
      emojiId: part.face.emojiId, key: part.face.key,
    },
  }]
  if (part.kind === 'reply') return [{
    elementType: 7, elementId: '', replyElement: {
      replayMsgId: part.reply.messageId, replayMsgSeq: part.reply.sequence,
      replyMsgClientSeq: part.reply.clientSequence, replyMsgTime: part.reply.time ? String(part.reply.time) : undefined,
      sourceMsgTextElems: [], replyMsgRevokeType: 0,
      sourceMsgIsIncPic: false, sourceMsgExpired: false,
    },
  }]
  if (part.kind === 'image') return [{
    elementType: 2, elementId: 'image-element', picElement: {
      fileName: part.upload.fileUuid, fileSize: '0', fileUuid: part.upload.fileUuid,
      fileSubId: '', md5HexStr: '', picWidth: 0, picHeight: 0,
    },
  }]
  if (part.kind === 'video') return [{
    elementType: 5, elementId: 'video-element', videoElement: {
      fileName: part.upload.fileUuid, fileSize: '0', fileUuid: part.upload.fileUuid,
      filePath: '', fileTime: 0, fileFormat: 2, thumbPath: new Map(),
    },
  }]
  return [{
    elementType: 3, elementId: 'file-element', fileElement: {
      fileName: part.spec.name, fileSize: String(part.spec.size), filePath: '',
      fileUuid: part.upload.fileUuid, fileSubId: '', fileMd5: part.spec.md5,
      fileSha: part.spec.sha1, fileSha3: '', file10MMd5: part.spec.file10MMd5,
    },
  }]
}

/** `multiForwardMsgWithComment` 收到的条目，按桥给 QQ 的顺序。 */
function mergedForwardEntries(f: ReturnType<typeof fixture>): Array<{ msgId: string, senderShowName?: string }> {
  const calls = (f.msg.multiForwardMsgWithComment as unknown as {
    mock: { calls: Array<[Array<{ msgId: string, senderShowName?: string }>]> }
  }).mock.calls
  return calls[0]?.[0] ?? []
}

function fixture() {
  let msgHandlers: Record<string, (...args: unknown[]) => unknown> = {}
  let buddyHandlers: Record<string, (...args: unknown[]) => unknown> = {}
  const buddyHandlerHistory: Array<Record<string, (...args: unknown[]) => unknown>> = []
  let profileHandlers: Record<string, (...args: unknown[]) => unknown> = {}
  let groupHandlers: Record<string, (...args: unknown[]) => unknown> = {}
  const groupHandlerHistory: Array<Record<string, (...args: unknown[]) => unknown>> = []
  let avsdkHandlers: Record<string, (...args: unknown[]) => unknown> = {}
  let avsdkAvailable = true
  const profileLevels = new Map<string, number>()
  const profileQqNumbers = new Map<string, string>()
  const profileInfos = new Map<string, {
    uid: string, uin: string, nick: string, remark: string, avatarUrl: string
    longNick?: string
    coreInfo?: { nick?: string, avatarUrl?: string, longNick?: string }
    baseInfo?: { longNick?: string }
  }>([['self', { uid: 'self', uin: '10000', nick: 'Self', remark: '', avatarUrl: '' }]])
  let avatarPath = avatarFixturePath
  const forceDownloadAvatar = vi.fn(async () => ({ result: 0, errMsg: '' }))
  const avatarUrls = new Map<string, string>()
  const sentBodies: Buffer[] = []
  const message: MsgRecord = {
    msgId: 'm1', msgSeq: 'seq1', chatType: 1, sendType: 1, senderUid: 'self', senderUin: '10000',
    peerUid: 'uid-1715311957', peerUin: '1715311957', peerName: 'xuuuuan',
    msgTime: '1800000000', sendStatus: 2, sendRemarkName: '', sendMemberName: '',
    sendNickName: 'Self', elements: [{ elementType: 1, elementId: 'e1', textElement: { content: 'hello' } }],
  }
  const msg = {
    addKernelMsgListener: vi.fn((listener: { handlers?: typeof msgHandlers }) => {
      msgHandlers = listener.handlers ?? listener as unknown as typeof msgHandlers
      return 'msg-listener'
    }),
    removeKernelMsgListener: vi.fn(),
    generateMsgUniqueId: vi.fn(() => 'generated-m1'),
    getMsgUniqueId: vi.fn(() => 'm1'),
    sendSsoCmdReqByContend: vi.fn<NonNullable<KernelMsgService['sendSsoCmdReqByContend']>>(),
    sendMsg: vi.fn(async (_id, _peer, elements) => {
      const files = elements.filter((element: { fileElement?: { filePath: string }, picElement?: { sourcePath?: string } }) =>
        element.fileElement || element.picElement)
      for (const file of files) {
        const { readFile } = await import('node:fs/promises')
        sentBodies.push(await readFile(file.fileElement?.filePath ?? file.picElement.sourcePath))
      }
      queueMicrotask(() => msgHandlers.onAddSendMsg?.(message))
      return { result: 0, errMsg: '' }
    }),
    recallMsg: vi.fn(async () => ({ result: 0, errMsg: '' })),
    setSpecificMsgReadAndReport: vi.fn(async () => ({ result: 0, errMsg: '' })),
    deleteMsg: vi.fn(async () => ({ result: 0, errMsg: '' })),
    forwardMsg: vi.fn(async () => ({ result: 0, errMsg: '', detailErr: new Map() })),
    multiForwardMsg: vi.fn(async () => ({ result: 0, errMsg: '' })),
    multiForwardMsgWithComment: vi.fn(async () => ({ result: 0, errMsg: '' })),
    getMultiMsg: vi.fn(async () => ({ result: 0, errMsg: '', msgList: [message] })),
    getMsgs: vi.fn(async () => ({ result: 0, errMsg: '', msgList: [message] })),
    getMsgsIncludeSelf: undefined as import('./kernel-types.js').KernelMsgService['getMsgsIncludeSelf'],
    getLatestDbMsgs: vi.fn(async () => ({ result: 0, errMsg: '', msgList: [message] })),
    getAioFirstViewLatestMsgs: undefined as import('./kernel-types.js').KernelMsgService['getAioFirstViewLatestMsgs'],
    getFirstUnreadMsgSeq: vi.fn(async () => ({ result: 4, errMsg: '', seq: '0' })),
    getABatchOfContactMsgBoxInfo: vi.fn(async () => ({
      result: 0, errMsg: '', contactMsgBoxInfos: [] as ContactMsgBoxInfo[],
    })),
    getRichMediaFilePath: vi.fn(() => ''),
    getRichMediaFilePathForGuild: vi.fn<NonNullable<KernelMsgService['getRichMediaFilePathForGuild']>>(() => ''),
    downloadRichMedia: undefined as KernelMsgService['downloadRichMedia'],
    getMsgsBySeqAndCount: vi.fn(async () => ({ result: 0, errMsg: '', msgList: [message] })),
    getMsgsByMsgId: vi.fn(async () => ({ result: 0, errMsg: '', msgList: [message] })),
    translatePtt2Text: vi.fn(async () => ({ result: 0, errMsg: '' })),
    getSourceOfReplyMsg: vi.fn(async () => ({ result: 0, errMsg: '', msgList: [] as MsgRecord[] })),
    getSourceOfReplyMsgByClientSeqAndTime: vi.fn(async () => ({
      result: 0, errMsg: '', msgList: [] as MsgRecord[],
    })),
    setMsgEmojiLikes: vi.fn(async () => ({ result: 0, errMsg: '' })),
    clickInlineKeyboardButton: vi.fn<NonNullable<KernelMsgService['clickInlineKeyboardButton']>>(async () => ({
      result: 0, errMsg: '', status: 0, promptText: '操作成功', promptType: 0, promptIcon: 0,
    })),
    getMsgEmojiLikesList: vi.fn<NonNullable<KernelMsgService['getMsgEmojiLikesList']>>(async () => ({
      result: 0, errMsg: '', emojiLikesList: [], cookie: '', isLastPage: true, isFirstPage: true,
    })),
    fetchFavEmojiList: vi.fn<NonNullable<KernelMsgService['fetchFavEmojiList']>>(async () => ({
      result: 0, errMsg: '', emojiInfoList: [],
    })),
    addFavEmoji: vi.fn<NonNullable<KernelMsgService['addFavEmoji']>>(async () => ({
      result: 0, errMsg: '', isExist: 0,
    })),
    deleteFavEmoji: vi.fn(async () => ({ result: 0, errMsg: '' })),
    fetchMarketEmoticonList: vi.fn<NonNullable<KernelMsgService['fetchMarketEmoticonList']>>(async () => ({
      result: 0, errMsg: '', marketEmoticonInfo: { roamEmojiTab: {
        timesTamp: 1, segmentFlag: -1, ordinaryTabinfoList: [], magicTabinfoList: [],
        smallTabinfoList: [], epIds: [],
      } },
    })),
    fetchBottomEmojiTableList: undefined as import('./kernel-types.js').KernelMsgService['fetchBottomEmojiTableList'],
    fetchMarketEmoticonShowImage: vi.fn(async () => ({ result: 0, errMsg: '' })),
    fetchMarketEmotionJsonFile: undefined as KernelMsgService['fetchMarketEmotionJsonFile'],
    fetchMarketEmoticonAioImage: vi.fn(async () => ({ result: 0, errMsg: '' })),
    getMarketEmoticonPath: vi.fn<NonNullable<KernelMsgService['getMarketEmoticonPath']>>(() => new Map()),
    getMarketEmoticonEncryptKeys: vi.fn(async () => ({ result: 0, errMsg: '', encryptKeyMap: new Map() })),
    fetchMarketEmoticonAuthDetail: vi.fn(async () => ({ result: 0, errMsg: '' })),
    getFavMarketEmoticonInfo: vi.fn(async () => ({
      result: 0, errMsg: '', favMarketEmoticonInfo: { eId: '', width: 240, height: 240, faceName: '' },
    })),
  }
  const recent = {
    getRecentContactList: vi.fn(async () => ({ result: 0, errMsg: '' })),
    getRecentContactInfos: vi.fn(async () => ({
      result: 0, errMsg: '', relation: [{
        chatType: 1, peerUid: 'uid-1715311957', peerUin: '1715311957', peerName: 'xuuuuan',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'm1', msgTime: '1800000000',
        senderUid: 'uid-1715311957', senderUin: '1715311957',
        abstractContent: [{ elementType: 1, content: 'hello preview' }],
      }],
    })),
  }
  const buddy = {
    addKernelBuddyListener: vi.fn((listener: { handlers?: typeof buddyHandlers }) => {
      buddyHandlers = listener.handlers ?? listener as unknown as typeof buddyHandlers
      buddyHandlerHistory.push(buddyHandlers)
      return 'buddy-listener'
    }), removeKernelBuddyListener: vi.fn(),
    getBuddyList: vi.fn(async () => ({ result: 0, errMsg: '' })),
    getBuddyReq: vi.fn<NonNullable<KernelBuddyService['getBuddyReq']>>(async () => ({ buddyReqs: [] })),
    getDoubtBuddyReq: undefined as KernelBuddyService['getDoubtBuddyReq'],
    approvalFriendRequest: vi.fn<NonNullable<KernelBuddyService['approvalFriendRequest']>>(async () => ({ result: 0, errMsg: '' })),
    getBuddyNick: vi.fn((uids: string[]) => new Map(uids.map((uid) => [uid, `nick-${uid}`]))),
    getBuddyRemark: vi.fn(() => new Map<string, string>()),
    getAvatarUrl: vi.fn((uids: string[], sizeType: number) => {
      expect(sizeType).toBe(2)
      return new Map(uids.flatMap((uid) => avatarUrls.has(uid) ? [[uid, avatarUrls.get(uid)!]] : []))
    }),
    setBlock: vi.fn(),
  }
  const profile = {
    addKernelProfileListener: vi.fn((listener: { handlers?: typeof profileHandlers }) => {
      profileHandlers = listener.handlers ?? listener as unknown as typeof profileHandlers
      return 'profile-listener'
    }),
    removeKernelProfileListener: vi.fn(),
    getUserSimpleInfo: vi.fn(async (_force: boolean, uids: string[]) => {
      queueMicrotask(() => profileHandlers.onProfileSimpleChanged?.(new Map(uids.map((uid) => {
        const { baseInfo: _baseInfo, ...simple } = profileInfos.get(uid)
          ?? { uid, uin: '', nick: '', remark: '', avatarUrl: '' }
        return [uid, simple]
      }))))
      return { result: 0, errMsg: '' }
    }),
    getCoreAndBaseInfo: vi.fn(async (_callFrom: string, uids: string[]) => new Map(uids.map((uid) => {
      const info = profileInfos.get(uid) ?? { uid, uin: '', nick: '', remark: '', avatarUrl: '' }
      return [uid, {
        uid: info.uid,
        uin: info.uin,
        coreInfo: { nick: info.coreInfo?.nick || info.nick, avatarUrl: info.coreInfo?.avatarUrl || info.avatarUrl },
        baseInfo: info.baseInfo,
      }]
    }))),
    fetchUserDetailInfo: vi.fn(async (_callFrom: string, uids: string[]) => {
      queueMicrotask(() => profileHandlers.onUserDetailInfoChanged?.({
        uid: uids[0],
        uin: profileQqNumbers.get(uids[0]!),
        commonExt: { qqLevel: profileLevels.get(uids[0]!) },
      }))
      return { result: 0, errMsg: '' }
    }),
  }
  const group = {
    addKernelGroupListener: vi.fn((listener: { handlers?: typeof groupHandlers }) => {
      groupHandlers = listener.handlers ?? listener as unknown as typeof groupHandlers
      groupHandlerHistory.push(groupHandlers)
      return 'group-listener'
    }), removeKernelGroupListener: vi.fn(),
    getGroupList: vi.fn(async () => ({ result: 0, errMsg: '' })),
    getSingleScreenNotifies: vi.fn<NonNullable<KernelGroupService['getSingleScreenNotifies']>>(async () => ({ notifies: [] })),
    operateSysNotify: vi.fn<NonNullable<KernelGroupService['operateSysNotify']>>(async () => ({ result: 0, errMsg: '' })),
    getGroupDetailInfo: vi.fn<NonNullable<KernelGroupService['getGroupDetailInfo']>>(async () => ({ result: 0, errMsg: '' })),
    modifyGroupDetailInfoV2: vi.fn<NonNullable<KernelGroupService['modifyGroupDetailInfoV2']>>(async () => ({
      result: 0, errMsg: '',
    })),
    getGroupBulletin: vi.fn<NonNullable<KernelGroupService['getGroupBulletin']>>(async () => ({ result: 0, errMsg: '' })),
    publishGroupBulletin: vi.fn<NonNullable<KernelGroupService['publishGroupBulletin']>>(async () => ({
      result: 0, errMsg: '',
    })),
    deleteGroupBulletin: vi.fn<NonNullable<KernelGroupService['deleteGroupBulletin']>>(async () => ({
      result: 0, errMsg: '',
    })),
    getGroupMsgMask: vi.fn<NonNullable<KernelGroupService['getGroupMsgMask']>>(async () => {
      queueMicrotask(() => groupHandlers.onGroupsMsgMaskResult?.([]))
      return { result: 0, errMsg: 'success' }
    }),
    setGroupMsgMask: vi.fn<NonNullable<KernelGroupService['setGroupMsgMask']>>(async () => ({ result: 0, errMsg: 'success' })),
    modifyMemberRole: vi.fn<NonNullable<KernelGroupService['modifyMemberRole']>>(async () => ({ result: 0, errMsg: 'success' })),
    kickMember: vi.fn<NonNullable<KernelGroupService['kickMember']>>(async (_groupCode, uids) => ({
      errCode: 0, errMsg: '', resultList: uids.map((uid) => ({ uid, result: 0 })),
    })),
    setMemberShutUp: vi.fn<NonNullable<KernelGroupService['setMemberShutUp']>>(async () => ({ result: 0, errMsg: 'success' })),
    getMemberInfo: vi.fn<NonNullable<KernelGroupService['getMemberInfo']>>(async () => ({ result: 1, errMsg: 'not found' })),
    createMemberListScene: vi.fn(() => 'scene'), destroyMemberListScene: vi.fn(),
    getNextMemberList: vi.fn(async () => ({
      errCode: 0, errMsg: '', result: {
        ids: [{ uid: 'member', index: 1 }],
        infos: new Map([['member', {
          uid: 'member', uin: '42', nick: 'Personal Name', remark: '',
          cardName: 'Group Alias', role: 2, avatarPath: '',
        }]]),
        finish: true,
      },
    })),
  }
  const avsdk = {
    addKernelAVSDKListener: vi.fn((listener: { handlers?: typeof avsdkHandlers }) => {
      avsdkHandlers = listener.handlers ?? listener as unknown as typeof avsdkHandlers
      return 'avsdk-listener'
    }),
    removeKernelAVSDKListener: vi.fn(),
  }
  const richMedia = {
    getGroupFileList: vi.fn<NonNullable<KernelRichMediaService['getGroupFileList']>>(() => {
      queueMicrotask(() => msgHandlers.onGroupFileInfoUpdate?.({
        retCode: 0, retMsg: '', clientWording: '', isEnd: true,
        item: [], allFileCount: 0, nextIndex: 0, reqId: 1,
      }))
      return 1
    }),
  }
  const robot = {
    getRobotUinRange: vi.fn<NonNullable<KernelRobotService['getRobotUinRange']>>(async () => ({
      response: { robotUinRanges: [] },
    })),
  }
  const uix = {
    getUid: vi.fn(async (uins: Set<string>) => ({ uidInfo: new Map([...uins].flatMap((uin) => {
      if (uin === '1715311957') return [[uin, 'uid-1715311957']]
      if (uin === '3998401572') return [[uin, 'actor-uid']]
      return []
    })) })),
    getUin: vi.fn(async () => ({ uinInfo: new Map([['uid-1715311957', '1715311957']]) })),
  }
  class Listener {
    handlers: typeof msgHandlers
    constructor(handlers: typeof msgHandlers) { this.handlers = handlers }
  }
  const kernel = {
    NodeIQQNTWrapperSession: { prototype: { init() {} } },
    NodeIKernelMsgListener: Listener,
    NodeIKernelBuddyListener: Listener,
    NodeIKernelProfileListener: Listener,
    NodeIKernelGroupListener: Listener,
    NodeIAVSDKListener: Listener,
  } as unknown as KernelModule
  // TipOff 服务只用来取 qun.qq.com 的 pskey（发布/删除群公告必需）。
  const tipOff = {
    getPskey: vi.fn(async () => ({
      result: 0, errMsg: '', domainPskeyMap: new Map([['qun.qq.com', 'qun-pskey']]),
    })),
  }
  const session = {
    getMsgService: () => msg,
    getTipOffService: () => tipOff,
    getRecentContactService: () => recent,
    getBuddyService: () => buddy,
    getProfileService: () => profile,
    getGroupService: () => group,
    getAVSDKService: vi.fn(() => avsdkAvailable ? avsdk : undefined),
    getRobotService: () => robot,
    getRichMediaService: () => richMedia,
    getAvatarService: () => ({
      getAvatarPath: () => avatarPath, forceDownloadAvatar,
      getGroupAvatarPath: () => avatarPath, getConfGroupAvatarPath: () => '',
      forceDownloadGroupAvatar: async () => ({ result: 0, errMsg: '' }),
    }),
    getUixConvertService: () => uix,
  } as unknown as KernelSession
  const imageUpload = vi.spyOn(QQPacketClient.prototype, 'uploadImage')
    .mockImplementation(async (_chat, _peer, _self, spec, source) => {
      const chunks: Buffer[] = []
      for await (const chunk of source) chunks.push(Buffer.from(chunk))
      sentBodies.push(Buffer.concat(chunks))
      return {
        fileUuid: spec.name, ipv4s: [], msgInfo: Buffer.from('msg-info'), msgInfoBodies: [],
      }
    })
  const fileUpload = vi.spyOn(QQPacketClient.prototype, 'uploadFile')
    .mockImplementation(async (_chat, _peer, _selfUin, _selfUid, spec, source) => {
      const chunks: Buffer[] = []
      for await (const chunk of source) chunks.push(Buffer.from(chunk))
      sentBodies.push(Buffer.concat(chunks))
      return { fileUuid: spec.name, fileHash: 'file-hash', exists: true, commandId: 95 }
    })
  let protocolSendCount = 0
  const protocolSend = vi.spyOn(QQPacketClient.prototype, 'sendDirectMessage')
    .mockImplementation(async (chatType, peerUid, peerUin, parts) => {
      const index = ++protocolSendCount
      const elements = parts.flatMap(testProtocolElements)
      queueMicrotask(() => msgHandlers.onAddSendMsg?.({
        ...message,
        msgId: index === 1 ? message.msgId : `m${index}`,
        chatType, peerUid, peerUin, sendStatus: 2, elements,
      }))
      return { sequence: BigInt(index), clientSequence: BigInt(index + 1), sendTime: 3 }
    })
  let groupFilePublishCount = 0
  const groupFilePublish = vi.spyOn(QQPacketClient.prototype, 'publishGroupFile')
    .mockImplementation(async (peerUin, fileUuid) => {
      const index = ++groupFilePublishCount
      queueMicrotask(() => msgHandlers.onAddSendMsg?.({
        ...message,
        msgId: index === 1 ? message.msgId : `group-file-${index}`,
        chatType: 2, peerUid: peerUin, peerUin, sendStatus: 2,
        elements: [{
          elementType: 3, elementId: 'file-element', fileElement: {
            fileName: fileUuid, fileSize: '4', filePath: '', fileUuid, fileSubId: '',
            fileMd5: '', fileSha: '', fileSha3: '', file10MMd5: '',
          },
        }],
      }))
      return { published: true }
    })
  const flashApplyFileset = vi.spyOn(QQPacketClient.prototype, 'applyFlashTransferFileset')
    .mockResolvedValue({
      fileSetId: 'fileset-1', uploadKey: 'fileset-1',
      shareLink: 'https://qfile.qq.com/q/share-code', expiresAt: 2_000_000_000_000,
    })
  const flashCommitFiles = vi.spyOn(QQPacketClient.prototype, 'commitFlashTransferFiles').mockResolvedValue()
  const flashCompleteFileset = vi.spyOn(QQPacketClient.prototype, 'completeFlashTransferFileset').mockResolvedValue()
  const flashPrepareUpload = vi.spyOn(QQPacketClient.prototype, 'prepareFlashTransferUpload')
    .mockResolvedValue({ fileId: 'server-file-id', uploadTime: 1, expireLeftTime: 2 })
  const flashUploadFile = vi.spyOn(QQPacketClient.prototype, 'uploadFlashTransferFile')
    .mockImplementation(async (_file, _prepared, source) => { for await (const _chunk of source) {} })
  const poke = vi.spyOn(QQPacketClient.prototype, 'poke').mockResolvedValue()
  const flashApplyUpload = vi.spyOn(QQPacketClient.prototype, 'applyFlashTransferUpload').mockResolvedValue()
  const flashSetReady = vi.spyOn(QQPacketClient.prototype, 'setFlashTransferFilesetReady').mockResolvedValue()
  return {
    kernel, session, msg, recent, buddy, profile, profileLevels, profileQqNumbers, group, avsdk, richMedia, uix, robot, tipOff,
    message, sentBodies,
    forceDownloadAvatar,
    imageUpload, fileUpload, protocolSend, groupFilePublish, poke,
    flashApplyFileset, flashCommitFiles, flashCompleteFileset, flashPrepareUpload,
    flashUploadFile, flashApplyUpload, flashSetReady,
    emitMessages(records: MsgRecord[]) {
      return msgHandlers.onMsgInfoListUpdate?.(records)
    },
    emitReceived(records: MsgRecord[]) {
      msgHandlers.onRecvMsg?.(records)
    },
    emitS2C(bytes: Uint8Array) {
      return msgHandlers.onRecvS2CMsg?.([...bytes])
    },
    emitSent(record: MsgRecord) {
      return msgHandlers.onAddSendMsg?.(record)
    },
    emitRecall(chatType: number, peerUid: string, msgSeq: string) {
      msgHandlers.onMsgRecall?.(chatType, peerUid, msgSeq)
    },
    emitDelete(chatType: number, peerUid: string, ids: string[]) {
      msgHandlers.onMsgDelete?.({ chatType, peerUid }, ids)
    },
    emitBuddyList(categories: Array<{ buddyList: unknown[] }>) {
      buddyHandlers.onBuddyListChange?.(categories)
    },
    emitBuddyInfo(infos: Map<string, unknown>) {
      buddyHandlers.onBuddyInfoChange?.(infos)
    },
    emitBuddyRequests(buddyReqs: unknown[]) {
      return buddyHandlers.onBuddyReqChange?.({ unreadNums: buddyReqs.length, buddyReqs })
    },
    emitDoubtBuddyRequests(payload: { reqId: string, cookie?: string, doubtList: unknown[] }) {
      return buddyHandlers.onDoubtBuddyReqChange?.(payload)
    },
    emitHistoricalBuddyRequests(index: number, buddyReqs: unknown[]) {
      return buddyHandlerHistory[index]?.onBuddyReqChange?.({ unreadNums: buddyReqs.length, buddyReqs })
    },
    setProfile(info: {
      uid: string, uin: string, nick: string, remark: string, avatarUrl: string
      longNick?: string
      coreInfo?: { nick?: string, avatarUrl?: string, longNick?: string }
      baseInfo?: { longNick?: string }
    }) {
      profileInfos.set(info.uid, info)
    },
    emitGroupList(groups: Array<{
      groupCode: string
      groupName: string
      remarkName?: string
      memberCount?: number
      memberRole?: number
      cmdUinMsgMask?: number
    }>) {
      groupHandlers.onGroupListUpdate?.(1, groups)
    },
    emitGroupRequests(doubt: boolean, notifies: unknown[], nextStartSeq = '') {
      return groupHandlers.onGroupSingleScreenNotifies?.(doubt, nextStartSeq, notifies)
    },
    emitHistoricalGroupRequests(index: number, doubt: boolean, notifies: unknown[], nextStartSeq = '') {
      return groupHandlerHistory[index]?.onGroupSingleScreenNotifies?.(doubt, nextStartSeq, notifies)
    },
    emitGroupRequestPayload(doubt: boolean, payload: unknown) {
      return groupHandlers.onGroupSingleScreenNotifies?.(doubt, payload)
    },
    emitGroupRequestUpdate(doubt: boolean, notifies: unknown[]) {
      return groupHandlers.onGroupNotifiesUpdated?.(doubt, notifies)
    },
    emitGroupMsgMasks(masks: Array<{ groupCode?: string, msgMask?: number }>) {
      groupHandlers.onGroupsMsgMaskResult?.(masks)
    },
    emitGroupDetail(group: {
      groupCode: string
      groupName: string
      remarkName?: string
      memberCount?: number
      memberRole?: number
    }) {
      groupHandlers.onGroupDetailInfoChange?.(group)
    },
    emitGroupDetailPayload(value: unknown) {
      groupHandlers.onGroupDetailInfoChange?.(value)
    },
    emitGroupBulletin(groupCode: string, value: unknown) {
      groupHandlers.onGroupBulletinChange?.(groupCode, value)
    },
    emitMemberList(info: {
      sceneId: string
      ids: Array<{ uid: string, index: number }>
      infos: Map<string, unknown>
      hasNext: boolean
    }) {
      groupHandlers.onMemberListChange?.(info)
    },
    emitMemberInfo(groupCode: string, members: Map<string, unknown>) {
      groupHandlers.onMemberInfoChange?.(groupCode, 0, members)
    },
    emitGroupFiles(result: import('./kernel-types.js').GroupFileListResult) {
      msgHandlers.onGroupFileInfoUpdate?.(result)
    },
    emitAVSDK(callback: string, ...args: unknown[]) {
      if (callback === 'OnInviteActionToAVSDK' && !types.isProxy(args[0]) && args[0] && typeof args[0] === 'object') {
        const invite = args[0]
        const relation = Object.getOwnPropertyDescriptor(invite, 'relation_id')
        const type = Object.getOwnPropertyDescriptor(invite, 'invite_type')
        const from = Object.getOwnPropertyDescriptor(invite, 'from_uid')
        if (typeof relation?.value === 'string' && typeof type?.value === 'number' && (!from || typeof from.value === 'string')) {
          const payload = typeof args[2] === 'string' ? args[2] : Buffer.isBuffer(args[2]) ? args[2].toString('base64') : 'test tuple payload'
          return avsdkHandlers[callback]?.({
            relation_id: relation.value, invite_type: type.value, from_uid: typeof from?.value === 'string' ? from.value : 'uid-1715311957',
          }, 0, payload)
        }
      }
      return avsdkHandlers[callback]?.(...args)
    },
    emitLegacyAVSDK(callback: string, ...args: unknown[]) {
      return avsdkHandlers[callback]?.(...args)
    },
    setAVSDKAvailable(value: boolean) {
      avsdkAvailable = value
    },
    setAvatarPath(path: string) {
      avatarPath = path
    },
    setAvatarUrl(uid: string, url: string) {
      avatarUrls.set(uid, url)
    },
  }
}

async function readStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

function pngWithSize(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const header = Buffer.alloc(8)
    header.writeUInt32BE(data.length, 0)
    header.write(type, 4, 'latin1')
    return Buffer.concat([header, data, Buffer.alloc(4)])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', Buffer.from([0x78, 0x9c, 0x00])),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** Minimal shipped emoji resource tree, which the reaction catalog needs. */
async function writeEmojiResourceRoot(root: string): Promise<void> {
  const resourceRoot = join(root, 'global', 'nt_data', 'Emoji', 'emoji-resource')
  await Promise.all([
    mkdir(join(resourceRoot, 'sysface_res', 'static'), { recursive: true }),
    mkdir(join(resourceRoot, 'sysface_res', 'apng'), { recursive: true }),
    mkdir(join(resourceRoot, 'emoji_res'), { recursive: true }),
  ])
  await writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({ emoji: [], sysface: [] }))
}
/** Minimal animated PNG: the static layout plus the acTL chunk QQ ships. */
function apngWithSize(width: number, height: number): Buffer {
  const png = pngWithSize(width, height)
  const animation = Buffer.alloc(8)
  animation.writeUInt32BE(2, 0)
  const header = Buffer.alloc(8)
  header.writeUInt32BE(animation.length, 0)
  header.write('acTL', 4, 'latin1')
  // The inserted chunk belongs after the signature and the IHDR chunk.
  const ihdrEnd = 8 + 8 + 13 + 4
  return Buffer.concat([
    png.subarray(0, ihdrEnd), header, animation, Buffer.alloc(4), png.subarray(ihdrEnd),
  ])
}

function zipFaceBundle(entries: ReadonlyArray<[string, Buffer]>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, data] of entries) {
    const nameBytes = Buffer.from(name, 'utf8')
    const compressed = deflateRawSync(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0008, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(nameBytes.length, 26)
    const descriptor = Buffer.alloc(16)
    descriptor.writeUInt32LE(0x08074b50, 0)
    descriptor.writeUInt32LE(faceAssetVersion(data), 4)
    descriptor.writeUInt32LE(compressed.length, 8)
    descriptor.writeUInt32LE(data.length, 12)
    locals.push(local, nameBytes, compressed, descriptor)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0008, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(faceAssetVersion(data), 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBytes)
    offset += local.length + nameBytes.length + compressed.length + descriptor.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

async function nextCallSignal(events: AsyncIterator<QQEvent>): Promise<Extract<QQEvent, { type: 'call-signal' }>> {
  for (;;) {
    const event = await events.next()
    if (event.done) throw new Error('event subscription closed before call signal')
    if (event.value.type === 'call-signal') return event.value
  }
}

describe('normalizeNativeHash', () => {
  it('preserves canonical hex digests and normalizes case', () => {
    expect(normalizeNativeHash('A0b1')).toBe('a0b1')
  })

  it('encodes native binary strings as JSON-safe hexadecimal bytes', () => {
    expect(normalizeNativeHash('\u0000\u0014\ud800')).toBe('0014efbfbd')
  })

  it('returns undefined for absent values', () => {
    expect(normalizeNativeHash(undefined)).toBeUndefined()
    expect(normalizeNativeHash('')).toBeUndefined()
  })
})

describe('QQKernelBridge', () => {
  const tempPaths: string[] = []
  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await Promise.all(tempPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
  })

  it('maps dialogs/history and confirms sends from the native listener', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const dialogs = await bridge.getDialogs()
    expect(dialogs.conversations[0]).toMatchObject({
      id: 'uid-1715311957', peerUin: '1715311957', title: 'xuuuuan',
    })
    expect(dialogs.conversations[0].lastMessage).toMatchObject({
      id: 'm1', parts: [{ type: 'text', text: 'hello' }],
    })
    expect(f.msg.getMsgsByMsgId).toHaveBeenCalledWith(expect.objectContaining({
      chatType: 1, peerUid: 'uid-1715311957',
    }), ['m1'])
    const history = await bridge.getHistory(dialogs.conversations[0])
    expect(history.messages[0]).toMatchObject({ id: 'm1', parts: [{ type: 'text', text: 'hello' }] })
    expect(f.msg.getLatestDbMsgs).toHaveBeenCalledWith(expect.objectContaining({
      chatType: 1, peerUid: 'uid-1715311957',
    }), 50)
    const sent = await bridge.send({
      conversationId: dialogs.conversations[0].id, text: 'hello', originRequestId: 'relay-send-1',
    }, Readable.from([]))
    expect(sent).toMatchObject({ id: 'm1', originRequestId: 'relay-send-1' })
    expect(sent.sourceIds).toBeUndefined()
    expect(f.msg.getMsgUniqueId).not.toHaveBeenCalled()
    expect(f.protocolSend).toHaveBeenCalledWith(
      1, 'uid-1715311957', '1715311957', [{ kind: 'text', text: 'hello' }], 'self',
    )
    expect(f.msg.sendMsg).not.toHaveBeenCalled()
  })

  it('rejects a flash-transfer stream whose framed bytes do not match the declared file size', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-flash-unit-'))
    tempPaths.push(directory)
    const f = fixture()
    const bridge = new QQKernelBridge({ tempPath: directory })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })

    await expect(bridge.createFlashTransfer({
      framing: 'length-prefixed-v1', files: [{ source: 'upload', name: 'short.txt', size: 5 }],
    }, Readable.from(framedUpload(Buffer.from('abc'))))).rejects.toThrow(/size mismatch/)
    expect(f.flashApplyFileset).not.toHaveBeenCalled()
  })

  it('rejects QQ flash-transfer reuse without remote MD5 and SHA-1 identity', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-flash-unit-'))
    tempPaths.push(directory)
    const f = fixture()
    const bridge = new QQKernelBridge({ tempPath: join(directory, 'bridge-cache') })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })

    await expect(bridge.createFlashTransfer({
      framing: 'length-prefixed-v1',
      files: [{
        source: 'qq-media', name: 'outside.bin', size: 7,
        locator: {
          messageId: 'm1', elementId: 'e1', chatType: 1, peerUid: 'friend',
          kind: 'file', fileName: 'outside.bin', filePath: 'C:\\QQ\\cache\\outside.bin',
        },
      }],
    }, Readable.from([]))).rejects.toThrow(/no reusable MD5\/SHA-1 identity/)
    expect(f.flashApplyFileset).not.toHaveBeenCalled()
  })

  it('uses QQ little-endian intermediate SHA-1 states for multi-slice flash uploads', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-flash-sha1-'))
    tempPaths.push(directory)
    const f = fixture()
    f.flashPrepareUpload.mockResolvedValue({
      rkey: 'slice-rkey', fileId: 'server-file-id', uploadTime: 1, expireLeftTime: 2,
    })
    let capturedState: Buffer[] = []
    f.flashUploadFile.mockImplementation(async (_file, _prepared, source, state) => {
      capturedState = state.map(Buffer.from)
      for await (const _chunk of source) {}
    })
    const bridge = new QQKernelBridge({ tempPath: directory })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
    const content = Buffer.from('crossgram-pure-protocol-flash-'.repeat(60_000)).subarray(0, 1_468_006)
    const first = content.subarray(0, 1024 * 1024)
    const second = content.subarray(first.length)
    const frame = (chunk: Buffer) => {
      const header = Buffer.alloc(4)
      header.writeUInt32BE(chunk.length)
      return Buffer.concat([header, chunk])
    }

    await bridge.createFlashTransfer({
      framing: 'length-prefixed-v1',
      files: [{ source: 'upload', name: 'multi.bin', size: content.length }],
    }, Readable.from(Buffer.concat([frame(first), frame(second), Buffer.alloc(4)])))

    expect(capturedState.map((value) => value.toString('hex'))).toEqual([
      'e78253d3828f255c741fdc97a9c929dd5ae0a724',
      createHash('sha1').update(content).digest('hex'),
    ])
  })

  it('emits an incoming call signal for an uncached direct peer', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({ result: 0, errMsg: '', relation: [] })
    const bridge = new QQKernelBridge()
    const subscription = bridge.subscribe()
    const events = subscription[Symbol.asyncIterator]()
    try {
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      f.emitAVSDK('OnInviteActionToAVSDK', {
        relation_id: '20001', invite_type: 1, from_uid: 'fixture-incoming-peer',
      }, 0, 'fixture-call-payload')

      await expect(nextCallSignal(events)).resolves.toMatchObject({
        signal: 'incoming',
        conversation: {
          id: 'fixture-incoming-peer', kind: 'direct', peerUid: 'fixture-incoming-peer', peerUin: '20001',
        },
      })
    } finally {
      bridge.unsubscribe(subscription)
      bridge.detach()
    }
  })

  it('controls only the exact active call through QQ renderer handlers', async () => {
    const f = fixture()
    const control = vi.fn().mockResolvedValue(undefined)
    const bridge = new QQKernelBridge({ callController: { control } })
    const subscription = bridge.subscribe()
    const events = subscription[Symbol.asyncIterator]()
    try {
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      f.emitAVSDK('OnInviteActionToAVSDK', {
        relation_id: '1715311957', invite_type: 1, from_uid: 'uid-1715311957',
      }, 0, 'renderer-control')
      const incoming = await nextCallSignal(events)

      await expect(bridge.controlCall('stale-call', 'accept')).rejects
        .toThrow('not authorized')
      expect(control).not.toHaveBeenCalled()
      await expect(bridge.controlCall(incoming.callId, 'accept')).resolves.toBeUndefined()
      expect(control).toHaveBeenCalledOnce()
      expect(control).toHaveBeenCalledWith('accept')
      await expect(nextCallSignal(events)).resolves.toMatchObject({
        signal: 'accept-requested', callId: incoming.callId,
      })

      await expect(bridge.controlCall(incoming.callId, 'hangup')).resolves.toBeUndefined()
      expect(control).toHaveBeenLastCalledWith('hangup')
      await expect(nextCallSignal(events)).resolves.toMatchObject({
        signal: 'logout-requested', callId: incoming.callId,
      })
    } finally {
      bridge.unsubscribe(subscription)
      bridge.detach()
    }
  })

  it.each([
    'QQNT_BRIDGE_AVSDK_TAP',
    'QQNT_BRIDGE_AVSDK_RAW',
    'QQNT_BRIDGE_AVSDK_ACTION_PROBE',
  ])('ignores %s while retaining the safe incoming-call projection', async (flag) => {
    vi.stubEnv(flag, '1')
    const f = fixture()
    const bridge = new QQKernelBridge()
    const subscription = bridge.subscribe()
    const events = subscription[Symbol.asyncIterator]()
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      expect(f.avsdk.addKernelAVSDKListener).toHaveBeenCalledOnce()
      f.emitAVSDK('OnInviteActionToAVSDK', {
        relation_id: '1715311957', invite_type: 1, from_uid: 'uid-1715311957',
      }, 0, '')
      await expect(nextCallSignal(events)).resolves.toMatchObject({
        type: 'call-signal', signal: 'incoming', media: 'voice',
      })
      expect((subscription as unknown as { values: QQEvent[] }).values).toEqual([])
      const messages = consoleLog.mock.calls.map(([message]) => String(message)).join('\n')
      expect(messages).not.toContain('native-avsdk')
      expect(messages).not.toContain('avsdk-action')
    } finally {
      bridge.unsubscribe(subscription)
      bridge.detach()
    }
  })

  it('retries listener registration when the AVSDK service becomes available later', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.setAVSDKAvailable(false)
    const bridge = new QQKernelBridge()
    try {
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      expect(f.avsdk.addKernelAVSDKListener).not.toHaveBeenCalled()
      f.setAVSDKAvailable(true)
      await vi.advanceTimersByTimeAsync(250)
      expect(f.avsdk.addKernelAVSDKListener).toHaveBeenCalledOnce()
    } finally {
      bridge.detach()
      vi.useRealTimers()
    }
  })

  it('confirms private packet sends by the returned client sequence without a listener callback', async () => {
    const f = fixture()
    f.protocolSend.mockResolvedValueOnce({ sequence: 0n, clientSequence: 1684n, sendTime: 3 })
    f.msg.getMsgsBySeqAndCount.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [{ ...f.message, msgSeq: '1684' }],
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const sent = await bridge.send({
      conversationId: 'uid-1715311957', text: 'hello', originRequestId: 'relay-private-sequence',
    }, Readable.from([]))

    expect(sent).toMatchObject({ id: 'm1', originRequestId: 'relay-private-sequence' })
    expect(f.msg.getMsgsBySeqAndCount).toHaveBeenCalledWith(expect.objectContaining({
      chatType: 1, peerUid: 'uid-1715311957',
    }), '1684', 1, true, true)
    expect(f.msg.getLatestDbMsgs).not.toHaveBeenCalled()
    expect(f.msg.sendMsg).not.toHaveBeenCalled()
  })

  it('loads history by sequence and reports the raw sequence range before hiding recalls', async () => {
    const f = fixture()
    const recalled = {
      ...f.message, msgId: 'recalled-seq', msgSeq: '97',
      elements: [{ elementType: 8, elementId: 'revoke', grayTipElement: { revokeElement: { operatorUid: 'self' } } }],
    }
    f.msg.getMsgsBySeqAndCount.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [
        { ...f.message, msgId: 'seq-96', msgSeq: '96' },
        recalled,
        { ...f.message, msgId: 'seq-100', msgSeq: '100' },
      ],
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const page = await bridge.getHistory(bridge.getConversation('uid-1715311957'), { beforeSeq: '100', limit: 5 })

    expect(f.msg.getMsgsBySeqAndCount).toHaveBeenCalledWith(expect.objectContaining({
      chatType: 1, peerUid: 'uid-1715311957',
    }), '100', 5, true, true)
    expect(page.messages.map((message) => message.id)).toEqual(['seq-96', 'seq-100'])
    expect(page.sequenceRange).toEqual({ min: '96', max: '100' })
    expect(page.nextCursor).toBeUndefined()
  })

  it('omits the sequence range when a sequence page is empty and rejects malformed sequences', async () => {
    const f = fixture()
    f.msg.getMsgsBySeqAndCount.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = bridge.getConversation('uid-1715311957')

    await expect(bridge.getHistory(conversation, { beforeSeq: '3', limit: 50 })).resolves.toEqual({ messages: [] })
    await expect(bridge.getHistory(conversation, { beforeSeq: 'abc' })).rejects.toThrow('invalid beforeSeq')
    await expect(bridge.getHistory(conversation, { beforeSeq: '0' })).rejects.toThrow('invalid beforeSeq')
  })

  it('surfaces native sequence history failures instead of returning cached messages', async () => {
    const f = fixture()
    f.msg.getMsgsBySeqAndCount.mockResolvedValue({ result: 5, errMsg: 'denied', msgList: [] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'), { beforeSeq: '9' }))
      .rejects.toThrow('getMsgsBySeqAndCount: denied (5)')
  })

  it.each([
    {
      kind: 'image',
      manifest: (png: Buffer) => ({
        conversationId: 'uid-1715311957', originRequestId: 'relay-image-send',
        media: [{ kind: 'image' as const, name: 'echo.png', size: png.length }],
      }),
      body: (png: Buffer) => Readable.from([png]),
    },
    {
      kind: 'sticker',
      manifest: () => ({
        conversationId: 'uid-1715311957', originRequestId: 'relay-sticker-send',
        sticker: {
          kind: 'sysface' as const, faceId: '476', faceType: 3, name: '/不是吧',
          packId: '3', stickerId: '476', sourceType: 1, stickerType: 2,
          resultId: 'result-476', imageType: 1, animated: true as const,
        },
      }),
      body: () => Readable.from([]),
    },
  ])('correlates an incomplete $kind add callback before publishing its local echo', async ({ kind, manifest, body }) => {
    const f = fixture()
    f.msg.getMsgUniqueId.mockReturnValue('0')
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const messageId = `${kind}-native-id`
    f.protocolSend.mockImplementationOnce(async (_chat, _peerUid, _peerUin, parts) => {
      const elements = parts.flatMap(testProtocolElements)
      queueMicrotask(async () => {
        await f.emitSent({
          ...f.message, msgId: messageId, msgTime: '0', sendStatus: 1,
          // QQ's first media callback can expose only a renderer placeholder.
          elements: [{ elementType: 1, elementId: 'placeholder', textElement: { content: `[${kind}]` } }],
        })
        await f.emitMessages([{ ...f.message, msgId: messageId, sendStatus: 2, elements }])
      })
      return { sequence: 1n, clientSequence: 2n, sendTime: 3 }
    })
    const subscription = bridge.subscribe()
    const nextEvent = subscription[Symbol.asyncIterator]().next()

    const sent = await bridge.send(manifest(png), body(png))
    const event = await nextEvent
    bridge.unsubscribe(subscription)

    expect(sent).toMatchObject({ id: messageId, originRequestId: `relay-${kind}-send` })
    expect(event.value).toMatchObject({
      type: 'message',
      message: { id: messageId, originRequestId: `relay-${kind}-send`, outgoing: true },
    })
  })

  it('tags a prepared video echo that QQ delivers before the send response', async () => {
    const f = fixture()
    f.msg.getMsgUniqueId.mockReturnValue('0')
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const messageId = 'video-native-id'
    f.protocolSend.mockImplementationOnce(async () => {
      // Production order: the finished onRecvMsg echo (videoElement named after
      // the uploaded file) is published ~360 ms before PbSendMsg answers.
      await f.emitMessages([{
        ...f.message, msgId: messageId, sendStatus: 2,
        elements: [{
          elementType: 5, elementId: 'video-element', videoElement: {
            fileName: 'clip.mp4', fileSize: '1084921', fileUuid: 'video-uuid',
            filePath: '', fileTime: 25, fileFormat: 2, thumbPath: new Map(),
          },
        }],
      }])
      return { sequence: 1n, clientSequence: 2n, sendTime: 3 }
    })
    const subscription = bridge.subscribe()
    const nextEvent = subscription[Symbol.asyncIterator]().next()

    const sent = await bridge.send({
      conversationId: 'uid-1715311957', originRequestId: 'relay-video-send',
      media: [{
        kind: 'video', name: 'clip.mp4', mimeType: 'video/mp4', size: 1084921,
        md5: 'a'.repeat(32), sha1: 'b'.repeat(40), sha1Checkpoints: ['b'.repeat(40), 'c'.repeat(40)],
      }],
      uploadedMedia: [{ kind: 'video', fileUuid: 'video-uuid', msgInfo: Buffer.from('m').toString('base64url') }],
    }, Readable.from([]))
    const event = await nextEvent
    bridge.unsubscribe(subscription)

    expect(sent).toMatchObject({ id: messageId, originRequestId: 'relay-video-send' })
    expect(event.value).toMatchObject({
      type: 'message',
      message: { id: messageId, originRequestId: 'relay-video-send', outgoing: true },
    })
  })

  it('does not confirm an outgoing group sticker with another member\'s concurrent incoming sticker', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-sticker-race-'))
    tempPaths.push(directory)
    const sourcePath = join(directory, 'self-sticker.png')
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    await writeFile(sourcePath, png)
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'top-msg', msgTime: '1796061880',
        senderUid: 'u_other', senderUin: '1944959603', abstractContent: [],
      }],
    })
    f.imageUpload.mockResolvedValueOnce({
      fileUuid: 'self-sticker-uuid', ipv4s: [], msgInfo: Buffer.from('msg-info'), msgInfoBodies: [],
    })
    let releaseSend!: (value: { sequence: bigint, clientSequence: bigint, sendTime: number }) => void
    const sendStarted = new Promise<void>((resolve) => {
      f.protocolSend.mockImplementationOnce(() => {
        resolve()
        return new Promise((done) => { releaseSend = done })
      })
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
    await bridge.getDialogs()

    const subscription = bridge.subscribe()
    const iterator = subscription[Symbol.asyncIterator]()
    const sendPromise = bridge.send({
      conversationId: '1002974327',
      originRequestId: 'relay-group-sticker-origin',
      sticker: {
        kind: 'favorite', resId: 'self-res', path: sourcePath, name: 'self-sticker.png',
        width: 1, height: 1, animated: false,
      },
    }, Readable.from([]))
    await sendStarted

    const nowSeconds = String(Math.floor(Date.now() / 1000))
    // 复现生产竞态：PbSendMsg 尚未返回前，群内另一名成员先发来一张收藏表情包。
    await f.emitMessages([{
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: '7714027062691651212', msgSeq: '2553422', msgTime: nowSeconds,
      sendType: 0, senderUid: 'u_other', senderUin: '1944959603',
      sendNickName: 'Other', sendMemberName: 'Other Card', sendStatus: 2,
      elements: [{
        elementType: 2, elementId: 'other-pic', picElement: {
          fileName: 'other.jpg', fileSize: '59257', picWidth: 1080, picHeight: 1243,
          md5HexStr: '4b7119a9928152ebff4c72c7386e004d',
          fileUuid: 'other-sticker-uuid', fileSubId: '', picSubType: 1,
        },
      }],
    }])

    const firstEvent = await iterator.next()
    expect(firstEvent.value).toMatchObject({
      type: 'message',
      message: { id: '7714027062691651212', outgoing: false, senderId: 'u_other' },
    })
    expect((firstEvent.value as { message?: { originRequestId?: string } }).message?.originRequestId).toBeUndefined()

    let settledEarly = false
    void sendPromise.then(() => { settledEarly = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(settledEarly).toBe(false)

    releaseSend({ sequence: 2553423n, clientSequence: 0n, sendTime: Number(nowSeconds) })
    await f.emitMessages([{
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: '7714027062691651612', msgSeq: '2553423', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000',
      sendNickName: 'Self', sendMemberName: 'Self Card', sendStatus: 2,
      elements: [{
        elementType: 2, elementId: 'self-pic', picElement: {
          fileName: 'self-sticker.png', fileSize: String(png.length), picWidth: 1, picHeight: 1,
          md5HexStr: 'e44e7ecfec99356632c13cd3eaa3e250',
          fileUuid: 'self-sticker-uuid', fileSubId: '', picSubType: 1,
        },
      }],
    }])

    const sent = await sendPromise
    const secondEvent = await iterator.next()
    bridge.unsubscribe(subscription)

    expect(sent).toMatchObject({
      id: '7714027062691651612',
      msgSeq: '2553423',
      outgoing: true,
      senderId: 'self',
      originRequestId: 'relay-group-sticker-origin',
    })
    expect(secondEvent.value).toMatchObject({
      type: 'message',
      message: {
        id: '7714027062691651612',
        outgoing: true,
        originRequestId: 'relay-group-sticker-origin',
      },
    })
  })

  it('does not confirm an outgoing text send with another member\'s identical incoming text', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'top-msg', msgTime: '1796061880',
        senderUid: 'u_other', senderUin: '1944959603', abstractContent: [],
      }],
    })
    let releaseSend!: (value: { sequence: bigint, clientSequence: bigint, sendTime: number }) => void
    const sendStarted = new Promise<void>((resolve) => {
      f.protocolSend.mockImplementationOnce(() => {
        resolve()
        return new Promise((done) => { releaseSend = done })
      })
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getDialogs()

    const subscription = bridge.subscribe()
    const iterator = subscription[Symbol.asyncIterator]()
    const sendPromise = bridge.send({
      conversationId: '1002974327', text: '+1', originRequestId: 'relay-text-origin',
    }, Readable.from([]))
    await sendStarted

    const nowSeconds = String(Math.floor(Date.now() / 1000))
    await f.emitMessages([{
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: 'other-plus-one', msgSeq: '3001', msgTime: nowSeconds,
      sendType: 0, senderUid: 'u_other', senderUin: '1944959603', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 't1', textElement: { content: '+1' } }],
    }])
    const incomingEvent = await iterator.next()
    expect(incomingEvent.value).toMatchObject({
      type: 'message',
      message: { id: 'other-plus-one', outgoing: false },
    })
    expect((incomingEvent.value as { message?: { originRequestId?: string } }).message?.originRequestId).toBeUndefined()

    releaseSend({ sequence: 3002n, clientSequence: 0n, sendTime: Number(nowSeconds) })
    await f.emitMessages([{
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: 'self-plus-one', msgSeq: '3002', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 't2', textElement: { content: '+1' } }],
    }])

    const sent = await sendPromise
    const echoEvent = await iterator.next()
    bridge.unsubscribe(subscription)

    expect(sent).toMatchObject({ id: 'self-plus-one', outgoing: true, originRequestId: 'relay-text-origin' })
    expect(echoEvent.value).toMatchObject({
      type: 'message',
      message: { id: 'self-plus-one', outgoing: true, originRequestId: 'relay-text-origin' },
    })
  })

  it('correlates concurrent outgoing favorite stickers by uploaded fileUuid when echoes arrive out of order', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-concurrent-stickers-'))
    tempPaths.push(directory)
    const sourcePath = join(directory, 'same-sticker.png')
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    await writeFile(sourcePath, png)
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'top-msg', msgTime: '1796061880',
        senderUid: 'self', senderUin: '10000', abstractContent: [],
      }],
    })
    f.imageUpload
      .mockResolvedValueOnce({ fileUuid: 'uuid-first', ipv4s: [], msgInfo: Buffer.from('a'), msgInfoBodies: [] })
      .mockResolvedValueOnce({ fileUuid: 'uuid-second', ipv4s: [], msgInfo: Buffer.from('b'), msgInfoBodies: [] })
    const releases: Array<(value: { sequence: bigint, clientSequence: bigint, sendTime: number }) => void> = []
    let bothStarted!: () => void
    const startedPromise = new Promise<void>((resolve) => { bothStarted = resolve })
    f.protocolSend.mockImplementation(() => new Promise((done) => {
      releases.push(done)
      if (releases.length === 2) bothStarted()
    }))

    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
    await bridge.getDialogs()

    const firstSend = bridge.send({
      conversationId: '1002974327',
      originRequestId: 'origin-first',
      sticker: {
        kind: 'favorite', resId: 'same', path: sourcePath, name: 'same-sticker.png',
        width: 1, height: 1, animated: false,
      },
    }, Readable.from([]))
    const secondSend = bridge.send({
      conversationId: '1002974327',
      originRequestId: 'origin-second',
      sticker: {
        kind: 'favorite', resId: 'same', path: sourcePath, name: 'same-sticker.png',
        width: 1, height: 1, animated: false,
      },
    }, Readable.from([]))
    await startedPromise

    const nowSeconds = String(Math.floor(Date.now() / 1000))
    // 第二张表情包先回包到达，必须匹配 origin-second 而不是误认给 origin-first。
    await f.emitMessages([{
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: 'msg-second', msgSeq: '4002', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{
        elementType: 2, elementId: 'pic-2', picElement: {
          fileName: 'same-sticker.png', fileSize: String(png.length), picWidth: 1, picHeight: 1,
          md5HexStr: 'e44e7ecfec99356632c13cd3eaa3e250',
          fileUuid: 'uuid-second', fileSubId: '', picSubType: 1,
        },
      }],
    }])
    await f.emitMessages([{
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: 'msg-first', msgSeq: '4001', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{
        elementType: 2, elementId: 'pic-1', picElement: {
          fileName: 'same-sticker.png', fileSize: String(png.length), picWidth: 1, picHeight: 1,
          md5HexStr: 'e44e7ecfec99356632c13cd3eaa3e250',
          fileUuid: 'uuid-first', fileSubId: '', picSubType: 1,
        },
      }],
    }])
    releases[0]!({ sequence: 4001n, clientSequence: 0n, sendTime: Number(nowSeconds) })
    releases[1]!({ sequence: 4002n, clientSequence: 0n, sendTime: Number(nowSeconds) })

    const [sentFirst, sentSecond] = await Promise.all([firstSend, secondSend])
    expect(sentFirst).toMatchObject({ id: 'msg-first', originRequestId: 'origin-first' })
    expect(sentSecond).toMatchObject({ id: 'msg-second', originRequestId: 'origin-second' })
  })

  it('matches a group send by its PbSendMsg sequence instead of another outgoing message with the same text', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'top-msg', msgTime: '1796061880',
        senderUid: 'self', senderUin: '10000', abstractContent: [],
      }],
    })
    const nowSeconds = String(Math.floor(Date.now() / 1000))
    f.protocolSend.mockResolvedValueOnce({ sequence: 5002n, clientSequence: 0n, sendTime: Number(nowSeconds) })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getDialogs()

    const subscription = bridge.subscribe()
    const iterator = subscription[Symbol.asyncIterator]()
    const sendPromise = bridge.send({
      conversationId: '1002974327', text: 'echo', originRequestId: 'origin-seq-5002',
    }, Readable.from([]))
    // 等待 PbSendMsg 返回 sequence=5002 并写入 pendingUnassigned。
    await Promise.resolve()
    await Promise.resolve()

    // 另一设备同秒发出的同文本消息 seq=5001 先到，不应抢占 seq=5002 的发送确认。
    await f.emitMessages([{
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: 'other-device-5001', msgSeq: '5001', msgTime: nowSeconds,
      sendType: 2, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 't1', textElement: { content: 'echo' } }],
    }])
    const firstEvent = await iterator.next()
    expect(firstEvent.value).toMatchObject({
      type: 'message',
      message: { id: 'other-device-5001', outgoing: true },
    })
    expect((firstEvent.value as { message?: { originRequestId?: string } }).message?.originRequestId).toBeUndefined()

    await f.emitMessages([{
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: 'relay-5002', msgSeq: '5002', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 't2', textElement: { content: 'echo' } }],
    }])

    const sent = await sendPromise
    const secondEvent = await iterator.next()
    bridge.unsubscribe(subscription)

    expect(sent).toMatchObject({ id: 'relay-5002', msgSeq: '5002', originRequestId: 'origin-seq-5002' })
    expect(secondEvent.value).toMatchObject({
      type: 'message',
      message: { id: 'relay-5002', originRequestId: 'origin-seq-5002' },
    })
  })

  it('cleans up pending send state when PbSendMsg fails so later outgoing messages are not mis-tagged', async () => {
    const f = fixture()
    f.protocolSend.mockRejectedValueOnce(new Error('group muted'))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.send({
      conversationId: 'uid-1715311957', text: 'failed-send', originRequestId: 'failed-origin',
    }, Readable.from([]))).rejects.toThrow('group muted')

    const subscription = bridge.subscribe()
    const nextEvent = subscription[Symbol.asyncIterator]().next()
    const nowSeconds = String(Math.floor(Date.now() / 1000))
    await f.emitMessages([{
      ...f.message,
      msgId: 'later-other-device', msgSeq: '6001', msgTime: nowSeconds,
      sendType: 2, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 't1', textElement: { content: 'failed-send' } }],
    }])

    const event = await nextEvent
    bridge.unsubscribe(subscription)
    expect(event.value).toMatchObject({
      type: 'message',
      message: { id: 'later-other-device', outgoing: true },
    })
    expect((event.value as { message?: { originRequestId?: string } }).message?.originRequestId).toBeUndefined()
  })

  it('does not confirm a polled group sticker with the previous self text returned by getMsgsBySeqAndCount', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-poll-seq-mismatch-'))
    tempPaths.push(directory)
    const sourcePath = join(directory, 'sticker.png')
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const stickerMd5 = createHash('md5').update(png).digest('hex')
    await writeFile(sourcePath, png)
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'top-msg', msgTime: '1796061880',
        senderUid: 'self', senderUin: '10000', abstractContent: [],
      }],
    })
    const nowSeconds = String(Math.floor(Date.now() / 1000))
    const previousTextRecord: MsgRecord = {
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: '7718688378148548678', msgSeq: '2698073', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 't1', textElement: { content: '突然想转起来打一把' } }],
    }
    const realStickerRecord: MsgRecord = {
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: '7718688387502956639', msgSeq: '2698074', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{
        elementType: 2, elementId: 'p1', picElement: {
          fileName: 'sticker.png', fileSize: String(png.length), picWidth: 1, picHeight: 1,
          md5HexStr: stickerMd5, fileUuid: 'sticker-2698074-uuid', fileSubId: '', picSubType: 1,
        },
      }],
    }
    f.protocolSend.mockImplementationOnce(async () => {
      queueMicrotask(() => void f.emitMessages([previousTextRecord]))
      return { sequence: 2698073n, clientSequence: 0n, sendTime: Number(nowSeconds) }
    })
    f.imageUpload.mockResolvedValueOnce({
      fileUuid: 'sticker-2698074-uuid', ipv4s: [], msgInfo: Buffer.from('msg-info'), msgInfoBodies: [],
    })
    f.protocolSend.mockResolvedValueOnce({ sequence: 2698074n, clientSequence: 0n, sendTime: Number(nowSeconds) })
    let pollSawStaleSeq!: () => void
    const stalePollDone = new Promise<void>((resolve) => { pollSawStaleSeq = resolve })
    f.msg.getMsgsBySeqAndCount.mockImplementation(async () => ({
      result: 0, errMsg: '', msgList: [previousTextRecord],
    }))
    f.msg.getLatestDbMsgs.mockImplementation(async () => {
      pollSawStaleSeq()
      return { result: 0, errMsg: '', msgList: [previousTextRecord] }
    })

    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
    try {
      await bridge.getDialogs()
      const subscription = bridge.subscribe()
      const iterator = subscription[Symbol.asyncIterator]()

      const firstSent = await bridge.send({
        conversationId: '1002974327', text: '突然想转起来打一把', originRequestId: 'origin-text-2698073',
      }, Readable.from([]))
      expect(firstSent).toMatchObject({
        id: '7718688378148548678', msgSeq: '2698073', originRequestId: 'origin-text-2698073',
      })
      const firstEvent = await iterator.next()
      expect(firstEvent.value).toMatchObject({
        type: 'message',
        message: { id: '7718688378148548678', originRequestId: 'origin-text-2698073' },
      })

      const secondPromise = bridge.send({
        conversationId: '1002974327',
        originRequestId: 'origin-sticker-2698074',
        sticker: {
          kind: 'favorite', resId: 'fav-2698074', path: sourcePath, name: 'sticker.png',
          width: 1, height: 1, animated: false,
        },
      }, Readable.from([]))
      let settledEarly = false
      void secondPromise.then(() => { settledEarly = true })

      // 复现线上竞态：300ms 轮询窗口已触发，getMsgsBySeqAndCount(2698074) 倒序返回了上一条文本 2698073。
      await stalePollDone
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(settledEarly).toBe(false)

      // 稍后真正的表情 onRecvMsg 到达，应准确确认到 2698074 且不覆盖前一条文本。
      await f.emitMessages([realStickerRecord])
      const secondSent = await secondPromise
      const secondEvent = await iterator.next()
      bridge.unsubscribe(subscription)

      expect(secondSent).toMatchObject({
        id: '7718688387502956639', msgSeq: '2698074', originRequestId: 'origin-sticker-2698074',
      })
      expect(secondEvent.value).toMatchObject({
        type: 'message',
        message: { id: '7718688387502956639', originRequestId: 'origin-sticker-2698074' },
      })
    } finally {
      bridge.detach()
    }
  })

  it('rejects stale seq and already-claimed msgId in getLatestDbMsgs when sending identical text back-to-back', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'top-msg', msgTime: '1796061880',
        senderUid: 'self', senderUin: '10000', abstractContent: [],
      }],
    })
    const nowSeconds = String(Math.floor(Date.now() / 1000))
    const firstRecord: MsgRecord = {
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: 'same-text-3001', msgSeq: '3001', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 't1', textElement: { content: '哈哈' } }],
    }
    const secondRecord: MsgRecord = {
      ...firstRecord, msgId: 'same-text-3002', msgSeq: '3002',
    }
    f.protocolSend.mockImplementationOnce(async () => {
      queueMicrotask(() => void f.emitMessages([firstRecord]))
      return { sequence: 3001n, clientSequence: 0n, sendTime: Number(nowSeconds) }
    })
    f.protocolSend.mockResolvedValueOnce({ sequence: 3002n, clientSequence: 0n, sendTime: Number(nowSeconds) })
    f.msg.getMsgsBySeqAndCount.mockResolvedValue({
      result: 0, errMsg: '', msgList: [firstRecord],
    })
    f.msg.getLatestDbMsgs
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [firstRecord] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [secondRecord, firstRecord] })

    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    try {
      await bridge.getDialogs()
      const firstSent = await bridge.send({
        conversationId: '1002974327', text: '哈哈', originRequestId: 'origin-same-1',
      }, Readable.from([]))
      expect(firstSent).toMatchObject({ id: 'same-text-3001', originRequestId: 'origin-same-1' })

      const secondSent = await bridge.send({
        conversationId: '1002974327', text: '哈哈', originRequestId: 'origin-same-2',
      }, Readable.from([]))
      expect(secondSent).toMatchObject({
        id: 'same-text-3002', msgSeq: '3002', originRequestId: 'origin-same-2',
      })
      expect(f.msg.getLatestDbMsgs).toHaveBeenCalledTimes(2)
    } finally {
      bridge.detach()
    }
  })

  it('skips stale private seq and confirms C2C multiline text with inline qq-face via sequence polling', async () => {
    const f = fixture()
    const nowSeconds = String(Math.floor(Date.now() / 1000))
    const olderPrivateRecord: MsgRecord = {
      ...f.message,
      msgId: 'c2c-198', msgSeq: '198', msgTime: nowSeconds,
      elements: [{ elementType: 1, elementId: 't1', textElement: { content: 'line1\rline2' } }],
    }
    const targetPrivateRecord: MsgRecord = {
      ...f.message,
      msgId: 'c2c-199', msgSeq: '199', msgTime: nowSeconds,
      elements: [
        { elementType: 1, elementId: 't1', textElement: { content: 'line1\rline2 ' } },
        { elementType: 6, elementId: 'f1', faceElement: { faceIndex: 14, faceType: 1, faceText: '/微笑' } },
      ],
    }
    f.protocolSend.mockResolvedValueOnce({ sequence: 0n, clientSequence: 199n, sendTime: Number(nowSeconds) })
    f.msg.getMsgsBySeqAndCount
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [olderPrivateRecord] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [targetPrivateRecord] })
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [olderPrivateRecord] })

    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    try {
      const sent = await bridge.send({
        conversationId: 'uid-1715311957',
        originRequestId: 'origin-c2c-199',
        textParts: [{
          text: 'line1\nline2 [微笑]',
          entities: [{ type: 'qq-face', offset: 12, length: 4, faceId: '14', faceType: 1 }],
        }],
      }, Readable.from([]))
      expect(sent).toMatchObject({ id: 'c2c-199', msgSeq: '199', originRequestId: 'origin-c2c-199' })
      expect(f.msg.getMsgsBySeqAndCount).toHaveBeenCalledTimes(2)
    } finally {
      bridge.detach()
    }
  })

  it('does not let a delayed onRecvMsg for a poll-confirmed send hijack a newer pending send', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'top-msg', msgTime: '1796061880',
        senderUid: 'self', senderUin: '10000', abstractContent: [],
      }],
    })
    const nowSeconds = String(Math.floor(Date.now() / 1000))
    const firstRecord: MsgRecord = {
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: 'poll-confirmed-4001', msgSeq: '4001', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 't1', textElement: { content: 'ping' } }],
    }
    const secondRecord: MsgRecord = {
      ...firstRecord, msgId: 'live-confirmed-4002', msgSeq: '4002',
    }
    f.protocolSend.mockResolvedValueOnce({ sequence: 4001n, clientSequence: 0n, sendTime: Number(nowSeconds) })
    f.msg.getMsgsBySeqAndCount.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [firstRecord],
    })
    let releaseSecondSend!: (value: { sequence: bigint, clientSequence: bigint, sendTime: number }) => void
    const secondSendStarted = new Promise<void>((resolve) => {
      f.protocolSend.mockImplementationOnce(() => {
        resolve()
        return new Promise((done) => { releaseSecondSend = done })
      })
    })

    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    try {
      await bridge.getDialogs()
      const subscription = bridge.subscribe()
      const iterator = subscription[Symbol.asyncIterator]()

      // 第一条发送经由轮询抢先确认，此时它的 onRecvMsg 尚未到达。
      const firstSent = await bridge.send({
        conversationId: '1002974327', text: 'ping', originRequestId: 'origin-4001',
      }, Readable.from([]))
      expect(firstSent).toMatchObject({ id: 'poll-confirmed-4001', originRequestId: 'origin-4001' })

      // 第二条同文本发送启动，尚未拿到 PbSendMsg sequence。
      const secondPromise = bridge.send({
        conversationId: '1002974327', text: 'ping', originRequestId: 'origin-4002',
      }, Readable.from([]))
      await secondSendStarted

      let secondSettledEarly = false
      void secondPromise.then(() => { secondSettledEarly = true })

      // 此时第一条消息的 onRecvMsg 迟到到达，必须保留 origin-4001 且绝不能抢占第二条发送。
      await f.emitMessages([firstRecord])
      const delayedFirstEvent = await iterator.next()
      expect(delayedFirstEvent.value).toMatchObject({
        type: 'message',
        message: { id: 'poll-confirmed-4001', originRequestId: 'origin-4001' },
      })
      await Promise.resolve()
      expect(secondSettledEarly).toBe(false)

      releaseSecondSend({ sequence: 4002n, clientSequence: 0n, sendTime: Number(nowSeconds) })
      await f.emitMessages([secondRecord])
      const secondSent = await secondPromise
      const secondEvent = await iterator.next()
      bridge.unsubscribe(subscription)

      expect(secondSent).toMatchObject({ id: 'live-confirmed-4002', originRequestId: 'origin-4002' })
      expect(secondEvent.value).toMatchObject({
        type: 'message',
        message: { id: 'live-confirmed-4002', originRequestId: 'origin-4002' },
      })
    } finally {
      bridge.detach()
    }
  })

  it('excludes already-claimed msgIds during poll confirmation even when no sequence hint exists', async () => {
    const f = fixture()
    const nowSeconds = String(Math.floor(Date.now() / 1000))
    const firstDeviceRecord: MsgRecord = {
      ...f.message,
      msgId: 'dev-1', msgSeq: '10', chatType: 8, peerUid: 'device-peer', peerUin: '', peerName: '我的设备',
      msgTime: nowSeconds, sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 'd1', textElement: { content: 'ping' } }],
    }
    const secondDeviceRecord: MsgRecord = {
      ...firstDeviceRecord, msgId: 'dev-2', msgSeq: '11',
    }
    f.msg.sendMsg.mockResolvedValue({ result: 0, errMsg: '' })
    f.msg.getLatestDbMsgs
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [firstDeviceRecord] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [firstDeviceRecord] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [secondDeviceRecord, firstDeviceRecord] })

    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    try {
      const firstSent = await bridge.send({
        conversationId: 'device:8:device-peer', text: 'ping', originRequestId: 'origin-dev-1',
      }, Readable.from([]))
      expect(firstSent).toMatchObject({ id: 'dev-1', originRequestId: 'origin-dev-1' })

      const secondSent = await bridge.send({
        conversationId: 'device:8:device-peer', text: 'ping', originRequestId: 'origin-dev-2',
      }, Readable.from([]))
      expect(secondSent).toMatchObject({ id: 'dev-2', originRequestId: 'origin-dev-2' })
      expect(f.msg.getLatestDbMsgs).toHaveBeenCalledTimes(3)
    } finally {
      bridge.detach()
    }
  })

  it('waits for in-flight PbSendMsg sequence when early onRecvMsg text differs, claiming origin before dispatch', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '280405790', peerUin: '280405790', peerName: 'Koishi On Topic',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'top-msg', msgTime: '1797655040',
        senderUid: 'u_other', senderUin: '1240148332', abstractContent: [],
      }],
    })
    const nowSeconds = String(Math.floor(Date.now() / 1000))
    const echoedRecord: MsgRecord = {
      ...f.message,
      chatType: 2, peerUid: '280405790', peerUin: '280405790', peerName: 'Koishi On Topic',
      msgId: '7720869797315634216', msgSeq: '857688', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 't1', textElement: { content: '做成一个我打开就能看的网页' } }],
    }
    let releaseSend!: (value: { sequence: bigint, clientSequence: bigint, sendTime: number }) => void
    const sendStarted = new Promise<void>((resolve) => {
      f.protocolSend.mockImplementationOnce(() => {
        resolve()
        return new Promise((done) => { releaseSend = done })
      })
    })
    f.msg.getMsgsBySeqAndCount.mockResolvedValue({ result: 0, errMsg: '', msgList: [] })
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [] })

    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    try {
      await bridge.getDialogs()
      const subscription = bridge.subscribe()
      const iterator = subscription[Symbol.asyncIterator]()

      const sendPromise = bridge.send({
        conversationId: '280405790',
        originRequestId: 'origin-early-echo-857688',
        textParts: [{
          type: 'text',
          text: '@橘宝 做成一个我打开就能看的网页',
          entities: [{ type: 'mention', offset: 0, length: 3, userId: 'u__iTk3Im8Cl9xUyJ6bUuC1Q', numericId: '3889004415' }],
        }],
      }, Readable.from([]))
      await sendStarted

      // onRecvMsg 抢在 MessageSvc.PbSendMsg 返回 sequence 之前到达，且 QQ 改写了正文。
      const emitPromise = f.emitMessages([echoedRecord])
      let emittedBeforeSequence = false
      const eventPromise = iterator.next().then((event) => {
        emittedBeforeSequence = true
        return event
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(emittedBeforeSequence).toBe(false)

      // 37ms 后 PbSendMsg 返回 sequence=857688；onMessages 应按序号精确认领并带 originRequestId 下发。
      releaseSend({ sequence: 857688n, clientSequence: 0n, sendTime: Number(nowSeconds) })
      const [sent, event] = await Promise.all([sendPromise, eventPromise])
      await emitPromise
      bridge.unsubscribe(subscription)

      expect(sent).toMatchObject({
        id: '7720869797315634216',
        msgSeq: '857688',
        originRequestId: 'origin-early-echo-857688',
      })
      expect(event.value).toMatchObject({
        type: 'message',
        message: {
          id: '7720869797315634216',
          originRequestId: 'origin-early-echo-857688',
        },
      })
      expect(f.msg.getMsgsBySeqAndCount).not.toHaveBeenCalled()
    } finally {
      bridge.detach()
    }
  })

  it('does not claim an unrelated outgoing message from another client while waiting for PbSendMsg sequence', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '280405790', peerUin: '280405790', peerName: 'Koishi On Topic',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'top-msg', msgTime: '1797655040',
        senderUid: 'self', senderUin: '10000', abstractContent: [],
      }],
    })
    const nowSeconds = String(Math.floor(Date.now() / 1000))
    const phoneRecord: MsgRecord = {
      ...f.message,
      chatType: 2, peerUid: '280405790', peerUin: '280405790', peerName: 'Koishi On Topic',
      msgId: 'phone-857688', msgSeq: '857688', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 't1', textElement: { content: '手机 QQ 发的' } }],
    }
    const bridgeRecord: MsgRecord = {
      ...phoneRecord,
      msgId: 'bridge-857689', msgSeq: '857689',
      elements: [{ elementType: 1, elementId: 't2', textElement: { content: '规范化后的正文' } }],
    }
    let releaseSend!: (value: { sequence: bigint, clientSequence: bigint, sendTime: number }) => void
    const sendStarted = new Promise<void>((resolve) => {
      f.protocolSend.mockImplementationOnce(() => {
        resolve()
        return new Promise((done) => { releaseSend = done })
      })
    })
    f.msg.getMsgsBySeqAndCount.mockResolvedValue({ result: 0, errMsg: '', msgList: [] })
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [] })

    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    try {
      await bridge.getDialogs()
      const subscription = bridge.subscribe()
      const iterator = subscription[Symbol.asyncIterator]()

      const sendPromise = bridge.send({
        conversationId: '280405790', text: '原始正文', originRequestId: 'origin-857689',
      }, Readable.from([]))
      await sendStarted

      const phoneEmit = f.emitMessages([phoneRecord])
      releaseSend({ sequence: 857689n, clientSequence: 0n, sendTime: Number(nowSeconds) })
      await phoneEmit
      const firstEvent = await iterator.next()
      expect(firstEvent.value).toMatchObject({
        type: 'message',
        message: { id: 'phone-857688' },
      })
      expect((firstEvent.value as { message?: { originRequestId?: string } }).message?.originRequestId).toBeUndefined()

      await f.emitMessages([bridgeRecord])
      const [sent, secondEvent] = await Promise.all([sendPromise, iterator.next()])
      bridge.unsubscribe(subscription)

      expect(sent).toMatchObject({ id: 'bridge-857689', msgSeq: '857689', originRequestId: 'origin-857689' })
      expect(secondEvent.value).toMatchObject({
        type: 'message',
        message: { id: 'bridge-857689', originRequestId: 'origin-857689' },
      })
    } finally {
      bridge.detach()
    }
  })

  it('confirms a finalized exact-sequence match in pollSentMessage even when QQ rewrites the text', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '280405790', peerUin: '280405790', peerName: 'Koishi On Topic',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'top-msg', msgTime: '1797655040',
        senderUid: 'self', senderUin: '10000', abstractContent: [],
      }],
    })
    const nowSeconds = String(Math.floor(Date.now() / 1000))
    const staleRecord: MsgRecord = {
      ...f.message,
      chatType: 2, peerUid: '280405790', peerUin: '280405790', peerName: 'Koishi On Topic',
      msgId: 'stale-857687', msgSeq: '857687', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 't0', textElement: { content: '前一条' } }],
    }
    const rewrittenGroupRecord: MsgRecord = {
      ...staleRecord,
      msgId: 'rewritten-857688', msgSeq: '857688',
      elements: [{ elementType: 1, elementId: 't1', textElement: { content: '做成一个我打开就能看的网页' } }],
    }
    const rewrittenFallbackRecord: MsgRecord = {
      ...staleRecord,
      msgId: 'rewritten-857689', msgSeq: '857689',
      elements: [{ elementType: 1, elementId: 't2', textElement: { content: '过滤后的 ***' } }],
    }
    f.protocolSend
      .mockResolvedValueOnce({ sequence: 857688n, clientSequence: 0n, sendTime: Number(nowSeconds) })
      .mockResolvedValueOnce({ sequence: 857689n, clientSequence: 0n, sendTime: Number(nowSeconds) })
    f.msg.getMsgsBySeqAndCount
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [staleRecord] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [rewrittenGroupRecord] })
      .mockResolvedValue({ result: 0, errMsg: '', msgList: [staleRecord] })
    f.msg.getLatestDbMsgs
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [staleRecord] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [rewrittenFallbackRecord, staleRecord] })

    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    try {
      await bridge.getDialogs()
      const firstSent = await bridge.send({
        conversationId: '280405790',
        originRequestId: 'origin-poll-seq-857688',
        textParts: [{
          type: 'text',
          text: '@橘宝 做成一个我打开就能看的网页',
          entities: [{ type: 'mention', offset: 0, length: 3, userId: 'u__iTk3Im8Cl9xUyJ6bUuC1Q', numericId: '3889004415' }],
        }],
      }, Readable.from([]))
      expect(firstSent).toMatchObject({
        id: 'rewritten-857688',
        msgSeq: '857688',
        originRequestId: 'origin-poll-seq-857688',
      })

      const secondSent = await bridge.send({
        conversationId: '280405790',
        originRequestId: 'origin-poll-db-857689',
        text: '过滤前的原文',
      }, Readable.from([]))
      expect(secondSent).toMatchObject({
        id: 'rewritten-857689',
        msgSeq: '857689',
        originRequestId: 'origin-poll-db-857689',
      })
    } finally {
      bridge.detach()
    }
  })

  it('loads the authoritative self profile before exposing the account and keeps it stable', async () => {
    const f = fixture()
    f.setProfile({
      uid: 'self', uin: '10000', nick: '', remark: '', avatarUrl: '',
      coreInfo: { nick: 'Canonical Self' },
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getUser('self')).resolves.toMatchObject({
      id: 'self', numericId: '10000', name: 'Canonical Self',
      avatar: { locator: { avatarUin: '10000' } },
    })
    f.emitMessages([{ ...f.message, sendNickName: 'A transient message name' }])
    await expect(bridge.getUser('self')).resolves.toMatchObject({ name: 'Canonical Self' })
  })

  it('resolves a plain QQ number to its UID before the profile lookup', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getUser('1715311957')).resolves.toMatchObject({
      id: 'uid-1715311957', numericId: '1715311957',
    })
    expect(f.uix.getUid).toHaveBeenCalledWith(new Set(['1715311957']))
  })

  it('answers a plain-number QQ id from the buddy cache without a UID conversion', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitBuddyList([{ buddyList: [{
      uid: 'uid-1715311957', uin: '1715311957', nick: 'Numbered Friend', remark: '', avatarUrl: '',
    }] }])

    await expect(bridge.getUser('1715311957')).resolves.toMatchObject({
      id: 'uid-1715311957', numericId: '1715311957',
    })
    expect(f.uix.getUid).not.toHaveBeenCalled()
  })

  it('rejects a plain QQ number that no cache entry or conversion resolves', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getUser('888999000')).rejects.toThrow('could not be resolved to a UID')
  })

  it('answers a plain-number user ID from the cache without a UID conversion', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitBuddyList([{ buddyList: [{
      uid: '99887766', uin: '99887766', nick: 'Cached Number', remark: '', avatarUrl: '',
    }] }])

    await expect(bridge.getUser('99887766')).resolves.toMatchObject({
      id: '99887766', numericId: '99887766', name: 'Cached Number',
    })
    expect(f.uix.getUid).not.toHaveBeenCalled()
  })

  it('loads a root longNick for an already named buddy and preserves it across partial updates', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitBuddyList([{ buddyList: [{
      uid: 'friend', uin: '10001', nick: 'Friend', remark: '', avatarUrl: '',
    }] }])
    f.setProfile({
      uid: 'friend', uin: '10001', nick: 'Friend', remark: '', avatarUrl: '', longNick: 'Root signature',
    })

    await expect(bridge.getUser('friend')).resolves.toMatchObject({
      name: 'Friend', signature: 'Root signature',
    })
    expect(f.profile.getUserSimpleInfo).toHaveBeenCalledWith(false, ['friend'])
    await expect(bridge.getContacts()).resolves.toMatchObject({
      users: expect.arrayContaining([expect.objectContaining({ id: 'friend', signature: 'Root signature' })]),
    })
    await bridge.getUser('friend')
    expect(f.profile.getUserSimpleInfo.mock.calls.filter(([, uids]) => uids[0] === 'friend')).toHaveLength(1)

    f.emitBuddyInfo(new Map([['friend', {
      uid: 'friend', uin: '10001', nick: 'Friend', remark: '', avatarUrl: '',
    }]]))
    await expect(bridge.getUser('friend')).resolves.toMatchObject({ signature: 'Root signature' })
    f.emitBuddyInfo(new Map([['friend', {
      uid: 'friend', uin: '10001', nick: 'Friend', remark: '', avatarUrl: '', longNick: '',
    }]]))
    await expect(bridge.getUser('friend')).resolves.toMatchObject({ signature: '' })
    expect(f.profile.getUserSimpleInfo.mock.calls.filter(([, uids]) => uids[0] === 'friend')).toHaveLength(1)
  })

  it('preserves a profile signature when the buddy snapshot arrives later without longNick', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.setProfile({
      uid: 'late-buddy', uin: '10003', nick: 'Profile Friend', remark: '', avatarUrl: '', longNick: 'Early signature',
    })

    await expect(bridge.getUser('late-buddy')).resolves.toMatchObject({ signature: 'Early signature' })
    f.emitBuddyList([{ buddyList: [{
      uid: 'late-buddy', uin: '10003', nick: 'Buddy Friend', remark: '', avatarUrl: '',
    }] }])
    await expect(bridge.getContacts()).resolves.toMatchObject({
      users: expect.arrayContaining([expect.objectContaining({ id: 'late-buddy', signature: 'Early signature' })]),
    })
  })

  it('loads longNick from coreInfo profiles', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.setProfile({
      uid: 'core', uin: '10002', nick: '', remark: '', avatarUrl: '',
      coreInfo: { nick: 'Core Friend', longNick: 'Core signature' },
    })

    await expect(bridge.getUser('core')).resolves.toMatchObject({
      name: 'Core Friend', signature: 'Core signature',
    })
  })

  it('loads the real QQNT signature from getCoreAndBaseInfo baseInfo', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.setProfile({
      uid: 'base', uin: '10004', nick: 'Base Friend', remark: '', avatarUrl: '',
      baseInfo: { longNick: 'Base signature' },
    })

    await expect(bridge.getUser('base')).resolves.toMatchObject({
      name: 'Base Friend', signature: 'Base signature',
    })
    expect(f.profile.getCoreAndBaseInfo).toHaveBeenCalledWith('nodeStore', ['base'])
  })

  it('keeps simple-profile signatures when core/base enrichment fails or times out', async () => {
    const rejected = fixture()
    rejected.profile.getCoreAndBaseInfo.mockRejectedValue(new Error('unsupported'))
    rejected.setProfile({
      uid: 'root-fallback', uin: '10005', nick: 'Root Fallback', remark: '', avatarUrl: '',
      longNick: 'Root fallback signature',
    })
    const rejectedBridge = new QQKernelBridge({ userResolveTimeoutMs: 20 })
    rejectedBridge.attach(rejected.kernel, rejected.session, {
      selfUin: '10000', selfUid: 'self', userPath: '/tmp',
    })
    await expect(rejectedBridge.getUser('root-fallback')).resolves.toMatchObject({
      signature: 'Root fallback signature',
    })

    const timedOut = fixture()
    timedOut.profile.getCoreAndBaseInfo.mockImplementation(() => new Promise(() => {}))
    timedOut.setProfile({
      uid: 'core-fallback', uin: '10006', nick: '', remark: '', avatarUrl: '',
      coreInfo: { nick: 'Core Fallback', longNick: 'Core fallback signature' },
    })
    const timedOutBridge = new QQKernelBridge({ userResolveTimeoutMs: 20 })
    timedOutBridge.attach(timedOut.kernel, timedOut.session, {
      selfUin: '10000', selfUid: 'self', userPath: '/tmp',
    })
    await expect(timedOutBridge.getUser('core-fallback')).resolves.toMatchObject({
      signature: 'Core fallback signature',
    })
  })

  it('hydrates a recent image abstract from the real message and bounds a missing UID lookup', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0,
      errMsg: '',
      relation: [{
        chatType: 2, peerUid: '1058754719', peerUin: '1058754719', peerName: 'Test Group',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'group-preview', msgTime: '1800000000',
        senderUid: 'u_group_member', senderUin: '42',
        abstractContent: [{ elementType: 1, content: 'group preview' }],
      }],
    })
    const actualImage: MsgRecord = {
      ...f.message,
      msgId: 'group-preview', msgSeq: '42', chatType: 2,
      peerUid: '1058754719', peerUin: '1058754719', peerName: 'Test Group',
      senderUid: 'u_group_member', senderUin: '42', sendType: 2,
      elements: [{ elementType: 2, elementId: 'actual-picture', picElement: {
        fileName: 'actual.png', fileSize: '4', picWidth: 16, picHeight: 16,
        md5HexStr: 'actual-md5', fileUuid: 'actual-uuid', fileSubId: '', picSubType: 0,
      } }],
    }
    f.msg.getMsgsByMsgId.mockResolvedValue({ result: 0, errMsg: '', msgList: [actualImage] })
    const bridge = new QQKernelBridge({ userResolveTimeoutMs: 20 })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const dialogs = await bridge.getDialogs()
    expect(dialogs.conversations).toMatchObject([{ id: '1058754719', title: 'Test Group' }])
    expect(dialogs.conversations[0].lastMessage).toMatchObject({
      id: 'group-preview', senderId: 'u_group_member', timestamp: 1_800_000_000,
      telegramMessageId: 42,
      parts: [{ type: 'media', media: { kind: 'image', name: 'actual.png' } }],
    })
    expect(JSON.stringify(dialogs.conversations[0].lastMessage)).not.toContain('group preview')
    await bridge.getDialogs()
    expect(f.msg.getMsgsByMsgId).toHaveBeenCalledOnce()
    expect(f.uix.getUin).not.toHaveBeenCalled()

    f.uix.getUin.mockImplementationOnce(() => new Promise(() => {}))
    await expect(bridge.getUser('u_hung')).resolves.toMatchObject({
      id: 'u_hung', name: 'u_hung', avatar: { id: 'avatar:user:u_hung' },
    })
  })

  it('marks an opaque message read through the native QQ API', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = bridge.getConversation('uid-1715311957')

    await bridge.markRead(conversation, 'opaque-message-id')

    expect(f.msg.setSpecificMsgReadAndReport).toHaveBeenCalledWith({
      chatType: 1, peerUid: 'uid-1715311957', guildId: '',
    }, 'opaque-message-id')
    f.msg.setSpecificMsgReadAndReport.mockResolvedValueOnce({ result: 5, errMsg: 'denied' })
    await expect(bridge.markRead(conversation, 'denied')).rejects.toThrow(
      'setSpecificMsgReadAndReport: denied (5)',
    )
  })

  it('treats QQ Data Not Existed mark-read responses as idempotent success', async () => {
    const f = fixture()
    f.msg.setSpecificMsgReadAndReport.mockResolvedValueOnce({
      result: 4, errMsg: 'Data Not Existed!',
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.markRead(
      bridge.getConversation('uid-1715311957'), 'already-gone',
    )).resolves.toMatchObject({ ok: true, unreadCount: 0, readMessageId: 'already-gone' })
  })

  it('keeps the newest real message when an older info update arrives later', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getDialogs()
    const events = bridge.subscribe()[Symbol.asyncIterator]()
    const newer: MsgRecord = {
      ...f.message,
      msgId: 'm2', msgSeq: '2', msgTime: '1800000002', sendType: 2,
      senderUid: 'friend', senderUin: '20000',
      elements: [{ elementType: 1, elementId: 'newer', textElement: { content: 'newest real message' } }],
    }
    const older: MsgRecord = {
      ...f.message,
      msgId: 'm-old', msgSeq: '1', msgTime: '1799999999',
      elements: [{ elementType: 1, elementId: 'older', textElement: { content: 'late old update' } }],
    }

    f.emitReceived([newer])
    await events.next()
    f.emitMessages([older])
    await events.next()

    expect((await bridge.getDialogs()).conversations[0].lastMessage).toMatchObject({
      id: 'm2', msgSeq: '2', parts: [{ type: 'text', text: 'newest real message' }],
    })
    await events.return?.()
  })

  it('loads the full recent-contact list and paginates dialogs after an opaque ID', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0,
      errMsg: '',
      relation: [
        { chatType: 2, peerUid: 'group-a', peerUin: 'group-a', peerName: 'A' },
        { chatType: 2, peerUid: 'group-b', peerUin: 'group-b', peerName: 'B' },
        { chatType: 2, peerUid: 'group-c', peerUin: 'group-c', peerName: 'C' },
      ],
    } as Awaited<ReturnType<typeof f.recent.getRecentContactInfos>>)
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const first = await bridge.getDialogs(undefined, 1)
    const second = await bridge.getDialogs(undefined, 1, first.conversations[0].id)

    expect(f.recent.getRecentContactList).toHaveBeenCalled()
    expect(first.conversations.map((item) => item.id)).toEqual(['group-a'])
    expect(first.nextCursor).toBe('1')
    expect(second.conversations.map((item) => item.id)).toEqual(['group-b'])
    expect(second.nextCursor).toBe('2')
  })

  it('exposes QQ data-line sessions as device conversations with native history', async () => {
    const f = fixture()
    const deviceMessage: MsgRecord = {
      ...f.message,
      msgId: 'device-message',
      chatType: 8,
      peerUid: 'device-peer',
      peerUin: '',
      peerName: '我的手机',
      elements: [{ elementType: 1, elementId: 'device-text', textElement: { content: 'saved' } }],
    }
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0,
      errMsg: '',
      relation: [{
        chatType: 8, peerUid: 'device-peer', peerUin: '', peerName: '我的手机',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'device-message', msgTime: '1800000000',
        senderUid: 'self', senderUin: '10000', abstractContent: [],
      }],
    })
    f.msg.getMsgsByMsgId.mockResolvedValue({ result: 0, errMsg: '', msgList: [deviceMessage] })
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [deviceMessage] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const dialogs = await bridge.getDialogs()
    expect(dialogs.conversations).toMatchObject([{
      id: 'device:8:device-peer', kind: 'direct', title: '我的手机', chatType: 8,
      avatar: undefined,
      lastMessage: { id: 'device-message', conversationId: 'device:8:device-peer' },
    }])
    await expect(bridge.getHistory(dialogs.conversations[0])).resolves.toMatchObject({
      messages: [{ id: 'device-message', conversationId: 'device:8:device-peer' }],
    })
    expect(f.msg.getLatestDbMsgs).toHaveBeenCalledWith(
      { chatType: 8, peerUid: 'device-peer', guildId: '' }, 50,
    )
  })

  it('sends text and images to a data-line session through the native QQ API', async () => {
    const f = fixture()
    const root = await mkdtemp(join(tmpdir(), 'qqnt-device-send-'))
    tempPaths.push(root)
    const bridge = new QQKernelBridge({ tempPath: root })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: root })
    const conversation = bridge.getConversation('device:8:device-peer')
    let sequence = 0
    f.msg.sendMsg.mockImplementation(async (_id, peer, elements) => {
      expect(peer).toMatchObject({ chatType: 8, peerUid: 'device-peer', guildId: 'generated-m1' })
      const record: MsgRecord = {
        ...f.message,
        msgId: `device-sent-${++sequence}`,
        msgSeq: String(sequence),
        chatType: 8,
        peerUid: 'device-peer',
        peerUin: '',
        peerName: '我的设备',
        sendStatus: 2,
        elements,
      }
      queueMicrotask(() => f.emitSent(record))
      return { result: 0, errMsg: '' }
    })

    await expect(bridge.send(
      { conversationId: conversation.id, text: 'keep this' }, Readable.from([]),
    )).resolves.toMatchObject({
      conversationId: 'device:8:device-peer',
      parts: [{ type: 'text', text: 'keep this' }],
    })
    const png = completePng(7, 9)
    await expect(bridge.send({
      conversationId: conversation.id,
      media: [{ kind: 'image', name: 'saved.png', width: 7, height: 9 }],
    }, Readable.from(png))).resolves.toMatchObject({
      conversationId: 'device:8:device-peer',
      parts: [{ type: 'media', media: { kind: 'image', name: 'saved.png', width: 7, height: 9 } }],
    })
    expect(f.msg.sendMsg).toHaveBeenCalledTimes(2)
    expect(f.protocolSend).not.toHaveBeenCalled()
    const image = f.msg.sendMsg.mock.calls[1]![2][0]?.picElement
    expect(image).toMatchObject({
      fileName: 'saved.png', fileSize: String(png.length), picWidth: 7, picHeight: 9,
      md5HexStr: createHash('md5').update(png).digest('hex'), original: true,
    })
    expect(await readFile(image!.sourcePath!)).toEqual(png)
  })

  it('lists native QQ group folders and files with downloadable media locators', async () => {
    const f = fixture()
    f.richMedia.getGroupFileList.mockImplementation((_groupCode, params) => {
      queueMicrotask(() => f.emitGroupFiles({
        retCode: 0, retMsg: '', clientWording: '', isEnd: false,
        allFileCount: 3, nextIndex: 2, reqId: 7,
        item: [{
          peerId: '1058754719', type: 2,
          folderInfo: {
            folderId: 'folder-a', parentFolderId: '', folderName: '资料',
            createTime: 100, modifyTime: 110, createUin: '42', creatorName: 'Alice',
            totalFileCount: 2, modifyUin: '42', modifyName: 'Alice', usedSpace: '9',
          },
        }, {
          peerId: '1058754719', type: 1,
          fileInfo: {
            fileModelId: 'model-a', fileId: 'uuid-a', fileName: 'manual.pdf', fileSize: '9',
            busId: 102, uploadedSize: '9', uploadTime: 200, deadTime: 0, modifyTime: 210,
            downloadTimes: 4, sha: 'sha', sha3: 'sha3', md5: 'md5', uploaderLocalPath: '',
            uploaderName: 'Bob', uploaderUin: '43', parentFolderId: '', localPath: '',
            transStatus: 0, transType: 0, elementId: 'element-a', isFolder: false,
          },
        }],
      }))
      expect(params).toMatchObject({ startIndex: 0, fileCount: 2, sortType: 1, sortOrder: 2 })
      return 7
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const page = await bridge.getGroupFiles(bridge.getConversation('2:1058754719'), { limit: 2 })

    expect(page).toMatchObject({
      total: 3, nextCursor: '2',
      items: [{ type: 'folder', id: 'folder-a', name: '资料' }, {
        type: 'file', id: 'uuid-a', name: 'manual.pdf', size: 9,
        media: { locator: {
          chatType: 2, peerUid: '1058754719', fileUuid: 'uuid-a', fileBizId: 102,
          fileName: 'manual.pdf', fileSize: '9', kind: 'file',
        } },
      }],
    })
  })

  it('treats the native group-file numeric return as a request token and waits for the callback', async () => {
    const f = fixture()
    f.richMedia.getGroupFileList.mockImplementation(() => {
      setTimeout(() => f.emitGroupFiles({
        retCode: 0, retMsg: '', clientWording: '', isEnd: true,
        item: [], allFileCount: 0, nextIndex: 0, reqId: 734,
      }), 5)
      return 734
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getGroupFiles(bridge.getConversation('2:1058754719')))
      .resolves.toEqual({ items: [], total: 0 })
  })

  it('reports the callback error instead of interpreting the native request token as a status', async () => {
    const f = fixture()
    f.richMedia.getGroupFileList.mockImplementation(() => {
      queueMicrotask(() => f.emitGroupFiles({
        retCode: 120, retMsg: 'denied', clientWording: '群文件访问被拒绝', isEnd: true,
        item: [], allFileCount: 0, nextIndex: 0, reqId: 735,
      }))
      return 735
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getGroupFiles(bridge.getConversation('2:1058754719')))
      .rejects.toThrow('QQNT group file listing failed: 群文件访问被拒绝')
  })

  it('paginates the complete ordered recent-contact snapshot instead of the small infos cache', async () => {
    const f = fixture()
    const full = Array.from({ length: 230 }, (_, index) => ({
      id: `contact-${index}`,
      contactId: `contact-${index}`,
      sortField: String(1_000 - index),
      chatType: 2 as const,
      peerUid: `group-${index}`,
      peerUin: `group-${index}`,
      peerName: `Group ${index}`,
      remark: '', avatarUrl: '', unreadCnt: '0', msgId: '', msgTime: '',
      senderUid: '', senderUin: '', abstractContent: [],
    }))
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: full.slice(0, 8),
    } as Awaited<ReturnType<typeof f.recent.getRecentContactInfos>>)
    Object.assign(f.recent, { getRecentContactListSync: () => ({
      errCode: 0,
      errMsg: '',
      sortedContactList: full.map((item) => item.contactId),
      changedList: full,
    }) })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const first = await bridge.getDialogs(undefined, 100)
    const second = await bridge.getDialogs(first.nextCursor, 100)
    const third = await bridge.getDialogs(second.nextCursor, 100)

    expect(first.conversations).toHaveLength(100)
    expect(first.total).toBe(230)
    expect(first.conversations[0]?.id).toBe('group-0')
    expect(first.nextCursor).toBe('100')
    expect(second.conversations[0]?.id).toBe('group-100')
    expect(second.nextCursor).toBe('200')
    expect(third.conversations).toHaveLength(30)
    expect(third.nextCursor).toBeUndefined()
  })

  it('prefers the count-aware recent snapshot over the truncated legacy cache', async () => {
    const f = fixture()
    const full = Array.from({ length: 230 }, (_, index) => ({
      id: `contact-${index}`,
      contactId: `contact-${index}`,
      sortField: String(1_000 - index),
      chatType: 2 as const,
      peerUid: `group-${index}`,
      peerUin: `group-${index}`,
      peerName: `Group ${index}`,
      remark: '', avatarUrl: '', unreadCnt: '0',
      msgId: `message-${index}`, msgSeq: String(index + 1), msgTime: String(1_800_000_000 - index),
      senderUid: `member-${index}`, senderUin: '',
      abstractContent: [{ elementType: 1, content: `Preview ${index}` }],
    }))
    const getRecentContactListSyncLimit = vi.fn(() => ({
      errCode: 0,
      errMsg: '',
      sortedContactList: full.map((item) => item.contactId),
      changedList: full,
    }))
    Object.assign(f.recent, {
      getRecentContactListSyncLimit,
      getRecentContactListSync: vi.fn(() => ({
        errCode: 0, errMsg: '',
        sortedContactList: full.map((item) => item.contactId),
        changedList: full.slice(0, 8),
      })),
    })
    f.msg.getMsgsByMsgId.mockImplementation(async (...args: unknown[]) => {
      const [peer, ids] = args as [{ peerUid: string }, string[]]
      const index = Number(ids[0]?.replace('message-', ''))
      return {
        result: 0, errMsg: '', msgList: [{
          ...f.message,
          msgId: ids[0], msgSeq: String(index + 1), msgTime: String(1_800_000_000 - index),
          chatType: 2, peerUid: peer.peerUid, peerUin: peer.peerUid, peerName: `Group ${index}`,
          elements: [{
            elementType: 1, elementId: `actual-${index}`, textElement: { content: `Actual ${index}` },
          }],
        }],
      }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const page = await bridge.getDialogs(undefined, 100)

    expect(getRecentContactListSyncLimit).toHaveBeenCalledWith(500)
    expect(page.total).toBe(230)
    expect(page.conversations[99]).toMatchObject({
      id: 'group-99',
      lastMessage: { id: 'message-99', parts: [{ type: 'text', text: 'Actual 99' }] },
    })
    expect(f.msg.getMsgsByMsgId).toHaveBeenCalledTimes(100)
  })

  it('waits for the asynchronous full recent-contact callback before returning dialogs', async () => {
    const f = fixture()
    let recentHandlers: Record<string, (...args: unknown[]) => unknown> = {}
    class RecentListener {
      handlers: typeof recentHandlers
      constructor(handlers: typeof recentHandlers) { this.handlers = handlers }
    }
    Object.assign(f.kernel, { NodeIKernelRecentContactListener: RecentListener })
    Object.assign(f.recent, {
      addKernelRecentContactListener(listener: { handlers?: typeof recentHandlers }) {
        recentHandlers = listener.handlers ?? listener as unknown as typeof recentHandlers
        return 'recent-listener'
      },
      removeKernelRecentContactListener() {},
    })
    const full = Array.from({ length: 12 }, (_, index) => ({
      chatType: 2 as const,
      peerUid: `group-${index}`,
      peerUin: `group-${index}`,
      peerName: `Group ${index}`,
    }))
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: full.slice(0, 8),
    } as Awaited<ReturnType<typeof f.recent.getRecentContactInfos>>)
    const recentTimers: NodeJS.Timeout[] = []
    f.recent.getRecentContactList.mockImplementation(async () => {
      recentTimers.push(setTimeout(() => recentHandlers.onRecentContactListChanged?.(full), 10))
      return { result: 0, errMsg: '' }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const dialogs = await bridge.getDialogs()

    expect(dialogs.conversations).toHaveLength(12)
    for (const timer of recentTimers) clearTimeout(timer)
    bridge.detach()
  })

  it('maps and sends native mention and reply elements without parsing opaque IDs', async () => {
    const f = fixture()
    f.message.elements = [{
      elementType: 7, elementId: 'reply', replyElement: {
        replayMsgId: '0', sourceMsgIdInRecords: 'opaque-original',
        sourceMsgTextElems: [], replyMsgRevokeType: 0,
        sourceMsgIsIncPic: false, sourceMsgExpired: false,
      },
    }, {
      elementType: 1, elementId: 'mention', textElement: {
        content: '@Alice', atType: 2, atUid: '12345', atTinyId: '', atNtUid: 'u_opaque_alice',
      },
    }, { elementType: 6, elementId: 'face', faceElement: {
      faceIndex: 14, faceText: '[微笑]', faceType: 1,
    } }, { elementType: 1, elementId: 'text', textElement: { content: ' hello' } }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const history = await bridge.getHistory(bridge.getConversation('uid-1715311957'))
    expect(history.messages[0]).toMatchObject({
      replyToId: 'opaque-original',
      parts: [{
        type: 'text', text: '@Alice',
        entities: [{ type: 'mention', offset: 0, length: 6, userId: 'u_opaque_alice', numericId: '12345' }],
      }, {
        type: 'text', text: '[微笑]',
        entities: [{ type: 'qq-face', offset: 0, length: 4, faceId: '14', faceType: 1 }],
      }, { type: 'text', text: ' hello' }],
    })

    f.msg.getMsgUniqueId.mockReturnValueOnce('0')
    await bridge.send({
      conversationId: 'uid-1715311957', replyToId: 'opaque-original',
      textParts: [{
        type: 'text', text: 'hi @Alice[微笑]!',
        entities: [
          { type: 'mention', offset: 3, length: 6, userId: 'u_opaque_alice', numericId: '12345' },
          { type: 'qq-face', offset: 9, length: 4, faceId: '14', faceType: 1 },
        ],
      }],
    }, Readable.from([]))
    expect(f.protocolSend).toHaveBeenCalledWith(
      1, 'uid-1715311957', '1715311957', [
        expect.objectContaining({ kind: 'reply', reply: expect.objectContaining({ messageId: 'opaque-original' }) }),
        { kind: 'text', text: 'hi ' },
        { kind: 'mention', text: '@Alice', userUid: 'u_opaque_alice', userUin: '12345' },
        { kind: 'face', face: { faceId: 14, faceType: 1 } },
        { kind: 'text', text: '!' },
      ], 'self',
    )
    expect(f.msg.sendMsg).not.toHaveBeenCalled()
  })

  it('sends the quoted message snapshot as SourceMsg.elems and falls back to replyToSequence', async () => {
    const f = fixture()
    const target: MsgRecord = {
      ...f.message, msgId: 'target-42', msgSeq: '42',
      elements: [
        {
          elementType: 7, elementId: 'nested-reply', replyElement: {
            replayMsgId: 'earlier-1', sourceMsgTextElems: [], replyMsgRevokeType: 0,
            sourceMsgIsIncPic: false, sourceMsgExpired: false,
          },
        },
        { elementType: 1, elementId: 't1', textElement: { content: 'quoted text' } },
        { elementType: 6, elementId: 't2', faceElement: { faceIndex: 14, faceText: '[微笑]', faceType: 1 } },
      ],
    }
    f.msg.getMsgsByMsgId.mockResolvedValueOnce({ result: 1, errMsg: 'missing', msgList: [] })
    f.msg.getMsgsBySeqAndCount.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [target] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await bridge.send({
      conversationId: 'uid-1715311957', replyToId: 'stale-id', replyToSequence: '42', text: 'hi',
    }, Readable.from([]))

    expect(f.msg.getMsgsByMsgId).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: 'uid-1715311957' }), ['stale-id'],
    )
    expect(f.msg.getMsgsBySeqAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: 'uid-1715311957' }), '42', 1, true, true,
    )
    const parts = f.protocolSend.mock.calls.at(-1)?.[3] ?? []
    const reply = parts[0]
    expect(reply?.kind).toBe('reply')
    if (reply?.kind !== 'reply') throw new Error('expected a reply part')
    expect(reply.reply).toMatchObject({
      messageId: 'target-42', sequence: '42', clientSequence: '42',
    })
    const elems = reply.reply.elems ?? []
    expect(elems).toHaveLength(2)
    expect(elems[0]?.text?.text).toBe('quoted text')
    expect(elems[1]?.face?.index).toBe(14)
  })

  it('skips gray tips when falling back to group replyToSequence and uses placeholders for media snapshots', async () => {
    const f = fixture()
    const grayTip: MsgRecord = {
      ...f.message,
      msgId: 'gray-tip-571', msgSeq: '571', chatType: 2, peerUid: '1058754719', peerUin: '1058754719',
      elements: [{
        elementType: 8, elementId: 'gt1', grayTipElement: {
          subElementType: 1, revokeElement: {
            operatorUid: 'u_op', origMsgSenderUid: 'u_sender', isSelfOperate: false, wording: '',
          },
        },
      }],
    }
    const groupTarget: MsgRecord = {
      ...f.message,
      msgId: 'real-group-571', msgSeq: '571', chatType: 2, peerUid: '1058754719', peerUin: '1058754719',
      senderUid: 'u_sender', senderUin: '1715311957', sendType: 2,
      elements: [
        { elementType: 1, elementId: 'e1', textElement: { content: 'see this ' } },
        {
          elementType: 2, elementId: 'e2', picElement: {
            fileName: 'photo.jpg', fileSize: '123', picWidth: 100, picHeight: 100,
            md5HexStr: 'deadbeef', fileUuid: 'pic-uuid', fileSubId: '',
          },
        },
      ],
    }
    f.msg.getMsgsByMsgId.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [] })
    f.msg.getMsgsBySeqAndCount.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [grayTip, groupTarget],
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.resolveConversation(2, '1058754719')

    await bridge.send({
      conversationId: '2:1058754719', replyToId: 'stale-group-id', replyToSequence: '571', text: 'got it',
    }, Readable.from([]))

    expect(f.msg.getMsgsBySeqAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ chatType: 2, peerUid: '1058754719' }), '571', 8, true, true,
    )
    const parts = f.protocolSend.mock.calls.at(-1)?.[3] ?? []
    const reply = parts[0]
    expect(reply?.kind).toBe('reply')
    if (reply?.kind !== 'reply') throw new Error('expected a reply part')
    expect(reply.reply).toMatchObject({
      messageId: 'real-group-571', sequence: '571', senderUin: '1715311957', senderUid: 'u_sender',
    })
    expect(reply.reply.elems?.map((item) => item.text?.text)).toEqual(['see this ', '[图片]'])
  })

  it('populates reply senderName, resolves missing reply senderUid from UIN, and maps mention-all entities', async () => {
    const f = fixture()
    const target: MsgRecord = {
      ...f.message,
      msgId: 'group-88', msgSeq: '88', chatType: 2, peerUid: '280405790', peerUin: '280405790',
      senderUid: '', senderUin: '1715311957', sendMemberName: 'GroupCardAnillc', sendNickName: 'Anillc', sendRemarkName: '',
      elements: [{ elementType: 1, elementId: 'e1', textElement: { content: 'hello' } }],
    }
    f.msg.getMsgsByMsgId.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [target] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.resolveConversation(2, '280405790')

    await bridge.send({
      conversationId: '2:280405790',
      replyToId: 'group-88',
      textParts: [{
        type: 'text',
        text: '@全体成员 看这里',
        entities: [{ type: 'mention-all', offset: 0, length: 5 }],
      }],
    }, Readable.from([]))

    const parts = f.protocolSend.mock.calls.at(-1)?.[3] ?? []
    expect(parts[0]).toMatchObject({
      kind: 'reply',
      reply: {
        messageId: 'group-88',
        sequence: '88',
        senderUin: '1715311957',
        senderUid: 'uid-1715311957',
        senderName: 'GroupCardAnillc',
      },
    })
    expect(parts[1]).toEqual({ kind: 'mention', text: '@全体成员', userUid: 'all', all: true })
    expect(parts[2]).toEqual({ kind: 'text', text: ' 看这里' })
  })

  it('keeps reply sequence hint when neither msgId nor seq lookup returns a source record', async () => {
    const f = fixture()
    f.msg.getMsgsByMsgId.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [] })
    f.msg.getMsgsBySeqAndCount.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await bridge.send({
      conversationId: 'uid-1715311957', replyToId: '9988', replyToSequence: '77', text: 'fallback',
    }, Readable.from([]))

    const parts = f.protocolSend.mock.calls.at(-1)?.[3] ?? []
    const reply = parts[0]
    expect(reply?.kind).toBe('reply')
    if (reply?.kind !== 'reply') throw new Error('expected a reply part')
    expect(reply.reply).toMatchObject({
      messageId: '9988', sequence: '77', clientSequence: '77', elems: [],
    })
  })

  it('maps QQ animated system faces as stickers, opens their catalog asset, and round-trips metadata', async () => {
    const f = fixture()
    f.message.elements = [{
      elementType: 6, elementId: 'large-face', faceElement: {
        faceIndex: 476, faceText: '/不是吧', faceType: 3,
        packId: '3', stickerId: '476', sourceType: 1, stickerType: 2,
        resultId: 'result-476', imageType: 1,
      },
    }]
    const addon = packetAddonFixture()
    addon.encodeFetchSysFacesRequest = vi.fn(() => ({
      command: 'OidbSvcTrpcTcp.0x9154_1', payload: Buffer.from('catalog-request'),
    }))
    addon.decodeFetchSysFacesResponse = vi.fn(() => [{
      faceId: '476', name: '/不是吧', url: 'https://face.qq.example/476.png',
      aniStickerType: 2, aniStickerPackId: 3, aniStickerId: 476, width: 320, height: 180,
    }])
    f.msg.sendSsoCmdReqByContend = vi.fn(async () => ({
      result: 0, errMsg: '', rspbuffer: Buffer.from('catalog-response'),
    }))
    const apng = Buffer.from('animated-system-face')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(apng, {
      headers: { 'content-type': 'image/apng', 'content-length': String(apng.length) },
    })))
    const bridge = new QQKernelBridge({ packetClient: { addon } })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const history = await bridge.getHistory(bridge.getConversation('uid-1715311957'))
    expect(history.messages[0].parts).toEqual([{ type: 'sticker', sticker: expect.objectContaining({
      stickerId: 'sysface:476', format: 'animated', mimeType: 'image/apng',
      reference: expect.objectContaining({
        kind: 'sysface', faceId: '476', faceType: 3, name: '/不是吧',
        packId: '3', stickerId: '476', sourceType: 1, stickerType: 2,
        resultId: 'result-476', imageType: 1, animated: true,
      }),
    }) }])
    const reference = history.messages[0].parts[0].type === 'sticker'
      ? history.messages[0].parts[0].sticker.reference
      : undefined
    expect(reference).toBeDefined()
    const asset = await bridge.openSticker(reference!)
    expect(asset).toMatchObject({ mimeType: 'image/apng', size: apng.length })
    expect(await readStream(asset.stream)).toEqual(apng)
    expect(reference).toMatchObject({
      kind: 'sysface', url: 'https://face.qq.example/476.png', width: 320, height: 180,
    })
    expect(f.msg.sendSsoCmdReqByContend).toHaveBeenCalledWith(
      'OidbSvcTrpcTcp.0x9154_1', Buffer.from('catalog-request'),
    )

    f.msg.getMsgUniqueId.mockReturnValueOnce('0')
    const sent = await bridge.send({ conversationId: 'uid-1715311957', sticker: reference! }, Readable.from([]))
    expect(f.protocolSend).toHaveBeenCalledWith(
      1, 'uid-1715311957', '1715311957', [{ kind: 'face', face: {
        faceId: 476, faceType: 3, packId: '3', stickerId: '476',
        sourceType: 1, stickerType: 2, resultId: 'result-476',
      } }], 'self',
    )
    expect(f.msg.sendMsg).not.toHaveBeenCalled()
    expect(sent.parts).toMatchObject([{ type: 'sticker', sticker: {
      stickerId: 'sysface:476', reference: {
        kind: 'sysface', faceId: '476', packId: '3', stickerId: '476',
        sourceType: 1, stickerType: 2, resultId: 'result-476', imageType: 1,
        url: 'https://face.qq.example/476.png', width: 320, height: 180,
      },
    } }])
  })

  it('serves a system face from the local download cache with its exact size', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-face-cache-'))
    tempPaths.push(root)
    const accountPath = join(root, 'account')
    const cacheRoot = join(accountPath, 'nt_data', 'Emoji', 'BaseEmojiSyastems', 'EmojiSystermResource')
    const animatedFace = apngWithSize(240, 240)
    const resourceRoot = join(root, 'global', 'nt_data', 'Emoji', 'emoji-resource')
    await Promise.all([
      mkdir(join(resourceRoot, 'sysface_res', 'static'), { recursive: true }),
      mkdir(join(resourceRoot, 'emoji_res'), { recursive: true }),
      mkdir(join(cacheRoot, '506', 'apng'), { recursive: true }),
    ])
    await writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({ emoji: [], sysface: [] }))
    await writeFile(join(cacheRoot, '506', 'apng', '506.png'), animatedFace)
    const bridge = new QQKernelBridge()
    const f = fixture()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: accountPath })
    vi.spyOn(bridge as any, 'packetClientForSession').mockReturnValue({
      getSysFaces: async () => [], getSysFace: async () => undefined,
    })
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('the cache must not reach the CDN') }))

    const reference = { kind: 'sysface' as const, faceId: '506', faceType: 3, name: '/捡到宝了', animated: true as const }
    const asset = await bridge.openSticker(reference)
    expect(asset).toMatchObject({ mimeType: 'image/apng', size: animatedFace.length })
    expect(await readStream(asset.stream)).toEqual(animatedFace)
    const meta = await bridge.resolveStickerAssetMeta(reference)
    expect(meta).toMatchObject({
      size: animatedFace.length, mimeType: 'image/apng', source: 'path', width: 240, height: 240,
    })
    expect(meta!.version).toBeGreaterThan(0)
    expect(await bridge.listFaceCatalog()).toEqual([
      expect.objectContaining({ faceId: '506', source: 'local', mimeType: 'image/apng' }),
    ])
    expect(JSON.stringify(await bridge.listFaceCatalog())).not.toContain(root)
  })

  it('unwraps the animated bundle a catalog face advertises', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-face-bundle-'))
    tempPaths.push(root)
    const accountPath = join(root, 'account')
    await writeEmojiResourceRoot(root)
    const staticFace = pngWithSize(240, 240)
    const animatedFace = apngWithSize(240, 240)
    const bundle = zipFaceBundle([
      ['506/png/506.png', staticFace],
      ['506/apng/506.png', animatedFace],
      ['506/lottie/506.json', Buffer.from('{"v":"5.7.0"}')],
    ])
    const addon = packetAddonFixture()
    addon.encodeFetchSysFacesRequest = vi.fn(() => ({
      command: 'OidbSvcTrpcTcp.0x9154_1', payload: Buffer.from('catalog-request'),
    }))
    addon.decodeFetchSysFacesResponse = vi.fn(() => [{
      faceId: '506', name: '/捡到宝了', url: 'https://face.qq.example/506_base_1790000000.zip',
      aniStickerType: 2, aniStickerPackId: 4, aniStickerId: 108, width: 240, height: 240,
    }])
    const f = fixture()
    f.msg.sendSsoCmdReqByContend = vi.fn(async () => ({
      result: 0, errMsg: '', rspbuffer: Buffer.from('catalog-response'),
    }))
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      requests.push(String(input))
      return new Response(bundle, { status: 200, headers: { 'content-type': 'application/zip' } })
    }))
    const bridge = new QQKernelBridge({ packetClient: { addon } })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: accountPath })

    const reference = { kind: 'sysface' as const, faceId: '506', faceType: 3, name: '/捡到宝了', animated: true as const }
    const asset = await bridge.openSticker(reference)
    expect(asset).toMatchObject({ mimeType: 'image/apng', size: animatedFace.length })
    expect(await readStream(asset.stream)).toEqual(animatedFace)
    // The animated batch address is derived from the catalog address first.
    expect(requests[0]).toBe('https://face.qq.example/506_adv_1790000000.zip')
    const meta = await bridge.resolveStickerAssetMeta(reference)
    expect(meta).toMatchObject({
      size: animatedFace.length,
      version: faceAssetVersion(animatedFace),
      mimeType: 'image/apng',
      source: 'bundle',
    })
    expect(await bridge.listFaceCatalog()).toEqual([
      expect.objectContaining({
        faceId: '506', source: 'remote', url: 'https://face.qq.example/506_base_1790000000.zip',
      }),
    ])
  })

  it('rebuilds the bundle address of a face the catalog has never listed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-face-probe-'))
    tempPaths.push(root)
    const accountPath = join(root, 'account')
    await writeEmojiResourceRoot(root)
    const animatedFace = apngWithSize(300, 300)
    const bundle = zipFaceBundle([['506/apng/506.png', animatedFace]])
    const addon = packetAddonFixture()
    addon.encodeFetchSysFacesRequest = vi.fn(() => ({
      command: 'OidbSvcTrpcTcp.0x9154_1', payload: Buffer.from('catalog-request'),
    }))
    // The catalog stops at face 488: 506 only exists on the CDN side.
    addon.decodeFetchSysFacesResponse = vi.fn(() => [{
      faceId: '488', name: '/新脸', url: 'https://face.qq.example/488_base_1790000000.zip',
      aniStickerType: 2, aniStickerPackId: 4, aniStickerId: 99, width: 300, height: 300,
    }])
    const f = fixture()
    f.msg.sendSsoCmdReqByContend = vi.fn(async () => ({
      result: 0, errMsg: '', rspbuffer: Buffer.from('catalog-response'),
    }))
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      requests.push(url)
      return url === 'https://face.qq.example/506_adv_1790000000.zip'
        ? new Response(bundle, { status: 200 })
        : new Response('not found', { status: 404 })
    }))
    const bridge = new QQKernelBridge({ packetClient: { addon } })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: accountPath })

    const reference = { kind: 'sysface' as const, faceId: '506', faceType: 3, name: '/捡到宝了', animated: true as const }
    const meta = await bridge.resolveStickerAssetMeta(reference)
    expect(meta).toMatchObject({ size: animatedFace.length, mimeType: 'image/apng', source: 'bundle' })
    expect(requests).toContain('https://face.qq.example/506_adv_1790000000.zip')
    const asset = await bridge.openSticker(reference)
    expect(await readStream(asset.stream)).toEqual(animatedFace)
    expect(asset).toMatchObject({ mimeType: 'image/apng', size: animatedFace.length })
  })

  it('merges runtime panel faces that describe their download info inline', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-runtime-panels-'))
    tempPaths.push(root)
    const resourceRoot = join(root, 'global', 'nt_data', 'Emoji', 'emoji-resource')
    await Promise.all([
      mkdir(join(resourceRoot, 'sysface_res', 'static'), { recursive: true }),
      mkdir(join(resourceRoot, 'emoji_res'), { recursive: true }),
    ])
    await writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({ emoji: [], sysface: [] }))
    const f = fixture()
    ;(f.session as any).getBaseEmojiService = () => ({
      fetchFullSysEmojis: vi.fn(async () => ({
        result: 0, errMsg: '', rsp: {
          superPanelResult: {
            SysEmojiGroupList: [{
              groupName: '新表情',
              SysEmojiList: [
                {
                  emojiId: '506', describe: '/捡到宝了', aniStickerType: 2, aniStickerPackId: 4, aniStickerId: 108,
                  downloadBaseEmojiInfo: { baseResDownloadUrl: 'https://face.qq.example/506_base_1790000000.zip' },
                },
                { emojiId: '507', describe: '/被发现了', qzoneCode: '10507' },
              ],
            }],
            downloadBaseEmojiInfo: [
              { emojiId: '507', advancedResDownloadUrl: 'https://face.qq.example/507_adv_1790000000.zip' },
            ],
          },
        },
      })),
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: join(root, 'account') })
    vi.spyOn(bridge as any, 'packetClientForSession').mockReturnValue({
      getSysFaces: async () => [], getSysFace: async () => undefined,
    })

    const catalog = await bridge.getReactionCatalog()
    expect(catalog.available.map((definition) => definition.key))
      .toEqual(expect.arrayContaining(['1:506', '1:507']))
    expect(await bridge.listFaceCatalog()).toEqual(expect.arrayContaining([
      expect.objectContaining({ faceId: '506', url: 'https://face.qq.example/506_base_1790000000.zip' }),
      expect.objectContaining({ faceId: '507', url: 'https://face.qq.example/507_adv_1790000000.zip' }),
    ]))
  })

  it('resolves received group and C2C reply targets when QQNT only exposes sequence metadata', async () => {
    const f = fixture()
    const original = { ...f.message, msgId: 'opaque-source', msgSeq: 'source-seq' }
    const reply = { ...f.message, msgId: 'reply', msgSeq: 'reply-seq', elements: [{
      elementType: 7, elementId: 'reply-element', replyElement: {
        replayMsgId: '0', replayMsgSeq: 'source-seq', sourceMsgIdInRecords: '0',
        sourceMsgTextElems: [], replyMsgRevokeType: 0,
        sourceMsgIsIncPic: false, sourceMsgExpired: false,
      },
    }, { elementType: 1, elementId: 'text', textElement: { content: 'group reply' } }],
    } satisfies MsgRecord
    f.msg.getLatestDbMsgs.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [reply] })
    f.msg.getMsgsBySeqAndCount.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [original] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'))).resolves.toMatchObject({
      messages: [{ id: 'reply', replyToId: 'opaque-source' }],
    })
    expect(f.msg.getMsgsBySeqAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: 'uid-1715311957' }), 'source-seq', 1, true, true,
    )

    const c2cReply = { ...reply, msgId: 'c2c-reply', elements: [{
      elementType: 7, elementId: 'reply-element', replyElement: {
        replayMsgId: '0', sourceMsgIdInRecords: '0', replyMsgClientSeq: 'client-seq', replyMsgTime: '1700000000',
        sourceMsgTextElems: [], replyMsgRevokeType: 0,
        sourceMsgIsIncPic: false, sourceMsgExpired: false,
      },
    }] } satisfies MsgRecord
    f.msg.getSourceOfReplyMsgByClientSeqAndTime.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [original],
    })
    f.msg.getMsgsByMsgId.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [c2cReply] })
    await expect(bridge.getMessage(bridge.getConversation('uid-1715311957'), 'c2c-reply')).resolves.toMatchObject({
      id: 'c2c-reply', replyToId: 'opaque-source',
    })
    expect(f.msg.getSourceOfReplyMsgByClientSeqAndTime).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: 'uid-1715311957' }), 'c2c-reply', 'client-seq', '1700000000',
    )
  })

  it('maps group message and reply sequences directly to Telegram IDs without loading the target', async () => {
    const f = fixture()
    const original = {
      ...f.message, chatType: 2, peerUid: '1058754719', peerUin: '1058754719',
      msgId: 'real-source', msgSeq: '5850632',
    } satisfies MsgRecord
    const nested = { ...original, msgId: 'nested-copy', records: [] }
    const reply = { ...original, msgId: 'reply', msgSeq: '5850634', records: [nested], elements: [{
      elementType: 7, elementId: 'reply-element', replyElement: {
        replayMsgId: '0', replayMsgSeq: '5850632', sourceMsgIdInRecords: 'nested-copy',
        sourceMsgTextElems: [], replyMsgRevokeType: 0,
        sourceMsgIsIncPic: false, sourceMsgExpired: false,
      },
    }] } satisfies MsgRecord
    f.msg.getLatestDbMsgs.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [reply, original] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getHistory(bridge.getConversation('1058754719'))).resolves.toMatchObject({
      messages: [
        {
          id: 'reply', replyToId: 'real-source',
          telegramMessageId: 5850634, telegramReplyToMessageId: 5850632,
        },
        { id: 'real-source', telegramMessageId: 5850632 },
      ],
    })
    expect(f.msg.getMsgsBySeqAndCount).not.toHaveBeenCalled()
    expect(f.msg.getSourceOfReplyMsg).not.toHaveBeenCalled()
  })

  it('resolves a group reply to the content msgId when a gray service sidecar reuses its sequence', async () => {
    const f = fixture()
    const original = {
      ...f.message, chatType: 2, peerUid: '1058754719', peerUin: '1058754719',
      msgId: 'real-source', msgSeq: '490124',
    } satisfies MsgRecord
    const grayTip = {
      ...original, msgId: 'gray-sidecar', elements: [{
        elementType: 6, elementId: 'poke', faceElement: {
          faceIndex: 0, faceType: 5, spokeSummary: 'Alice poked Bob',
        },
      }],
    } satisfies MsgRecord
    const reply = {
      ...original, msgId: 'reply', msgSeq: '490125', elements: [{
        elementType: 7, elementId: 'reply-element', replyElement: {
          replayMsgId: '0', replayMsgSeq: '490124', sourceMsgIdInRecords: '0',
          sourceMsgTextElems: [], replyMsgRevokeType: 0,
          sourceMsgIsIncPic: false, sourceMsgExpired: false,
        },
      }, { elementType: 1, elementId: 'text', textElement: { content: 'reply' } }],
    } satisfies MsgRecord
    f.msg.getLatestDbMsgs.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [reply, grayTip, original],
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getHistory(bridge.getConversation('1058754719'))).resolves.toMatchObject({
      messages: [
        { id: 'reply', replyToId: 'real-source', telegramReplyToMessageId: 490124 },
        { id: 'gray-sidecar', serviceAction: { type: 'custom' } },
        { id: 'real-source' },
      ],
    })
    expect(f.msg.getMsgsBySeqAndCount).not.toHaveBeenCalled()
  })

  it('loads enough group sequence candidates to recover an exact content msgId', async () => {
    const f = fixture()
    const original = {
      ...f.message, chatType: 2, peerUid: '1058754719', peerUin: '1058754719',
      msgId: 'real-source', msgSeq: '490124',
    } satisfies MsgRecord
    const grayTip = {
      ...original, msgId: 'gray-sidecar', elements: [{
        elementType: 6, elementId: 'poke', faceElement: {
          faceIndex: 0, faceType: 5, spokeSummary: 'Alice poked Bob',
        },
      }],
    } satisfies MsgRecord
    const reply = {
      ...original, msgId: 'reply', msgSeq: '490125', elements: [{
        elementType: 7, elementId: 'reply-element', replyElement: {
          replayMsgId: '0', replayMsgSeq: '490124', sourceMsgIdInRecords: '0',
          sourceMsgTextElems: [], replyMsgRevokeType: 0,
          sourceMsgIsIncPic: false, sourceMsgExpired: false,
        },
      }],
    } satisfies MsgRecord
    f.msg.getMsgsByMsgId.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [reply] })
    f.msg.getMsgsBySeqAndCount.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [grayTip, original],
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getMessage(bridge.getConversation('1058754719'), 'reply')).resolves.toMatchObject({
      id: 'reply', replyToId: 'real-source', telegramReplyToMessageId: 490124,
    })
    expect(f.msg.getMsgsBySeqAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: '1058754719' }), '490124', 8, true, true,
    )
  })

  it('resolves an adjacent direct reply from the same batch without loading its target', async () => {
    const f = fixture()
    const original = { ...f.message, msgId: 'direct-source', msgSeq: '101' } satisfies MsgRecord
    const reply = { ...f.message, msgId: 'direct-reply', msgSeq: '102', elements: [{
      elementType: 7, elementId: 'reply-element', replyElement: {
        replayMsgId: '0', replayMsgSeq: '101', sourceMsgIdInRecords: 'nested-copy',
        sourceMsgTextElems: [], replyMsgRevokeType: 0,
        sourceMsgIsIncPic: false, sourceMsgExpired: false,
      },
    }] } satisfies MsgRecord
    f.msg.getLatestDbMsgs.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [reply, original] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'))).resolves.toMatchObject({
      messages: [{ id: 'direct-reply', replyToId: 'direct-source' }, { id: 'direct-source' }],
    })
    expect(f.msg.getMsgsBySeqAndCount).not.toHaveBeenCalled()
    expect(f.msg.getSourceOfReplyMsgByClientSeqAndTime).not.toHaveBeenCalled()
  })

  it('prefers the real replay message ID over QQNT records snapshot IDs', async () => {
    const f = fixture()
    f.message.elements = [{
      elementType: 7, elementId: 'reply', replyElement: {
        replayMsgId: 'real-source', sourceMsgIdInRecords: 'nested-copy',
        sourceMsgTextElems: [], replyMsgRevokeType: 0,
        sourceMsgIsIncPic: false, sourceMsgExpired: false,
      },
    }]
    f.message.records = [{ ...f.message, msgId: 'nested-copy', msgSeq: 'source-seq', records: [] }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'))).resolves.toMatchObject({
      messages: [{ replyToId: 'real-source' }],
    })
  })

  it('sends a group poke burst and publishes the notice QQ records', async () => {
    const f = fixture()
    const calls: Array<{ chatType: number, peer: string, targetUin: string }> = []
    f.poke.mockImplementation(async (chatType, peer, targetUin) => {
      calls.push({ chatType, peer, targetUin })
    })
    const notice: MsgRecord = {
      ...f.message, msgId: 'poke-notice', msgSeq: '125', chatType: 2, sendStatus: 2, sendType: 1,
      peerUid: '1058754719', peerUin: '1058754719', peerName: 'Test Group',
      msgTime: String(Math.floor(Date.now() / 1000)),
      elements: [{ elementType: 6, elementId: 'poke', faceElement: {
        faceIndex: 0, faceType: 5, spokeSummary: '你戳了戳Bob',
      } }],
    }
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [notice] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    const result = await bridge.sendPoke(bridge.getConversation('1058754719'), 'uid-1715311957', 3)

    expect(calls).toEqual([
      { chatType: 2, peer: '1058754719', targetUin: '1715311957' },
      { chatType: 2, peer: '1058754719', targetUin: '1715311957' },
      { chatType: 2, peer: '1058754719', targetUin: '1715311957' },
    ])
    expect(result.count).toBe(3)
    expect(result.message).toMatchObject({
      id: 'poke-notice', serviceAction: { type: 'custom', text: '你戳了戳Bob' },
    })
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message', message: { id: 'poke-notice' } },
    })
  })

  it('sends a private poke to the friend and reuses the notice the listener delivered', async () => {
    const f = fixture()
    const calls: Array<{ chatType: number, peer: string, targetUin: string }> = []
    const notice: MsgRecord = {
      ...f.message, msgId: 'private-poke', msgSeq: '91', chatType: 1, sendStatus: 2, sendType: 1,
      senderUid: 'self', senderUin: '10000', peerUid: 'uid-1715311957', peerUin: '1715311957',
      msgTime: String(Math.floor(Date.now() / 1000)),
      elements: [{ elementType: 8, elementId: 'poke', grayTipElement: {
        jsonGrayTipElement: {
          busiId: '1061', recentAbstract: '',
          jsonStr: JSON.stringify({ items: [
            { type: 'qq', uid: 'self', nm: 'Self' },
            { type: 'nor', txt: '戳了戳' },
            { type: 'qq', uid: 'uid-1715311957', nm: 'xuuuuan' },
          ] }),
        },
      } }],
    }
    f.poke.mockImplementation(async (chatType, peer, targetUin) => {
      calls.push({ chatType, peer, targetUin })
      await f.emitMessages([notice])
    })
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [notice] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    const result = await bridge.sendPoke(bridge.getConversation('uid-1715311957'), 'uid-1715311957', 1)

    expect(calls).toEqual([{ chatType: 1, peer: '1715311957', targetUin: '1715311957' }])
    expect(result.message?.id).toBe('private-poke')
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message', message: { id: 'private-poke' } },
    })
    // The listener already published the notice; the confirmation must not repeat it.
    await expect(Promise.race([
      events.next(),
      new Promise((resolve) => setTimeout(() => resolve('idle'), 50)),
    ])).resolves.toBe('idle')
  })

  it('rejects poke bursts and targets QQ cannot accept', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.sendPoke(bridge.getConversation('1058754719'), 'uid-1715311957', 11))
      .rejects.toThrow('QQ poke count must be between 1 and 10')
    await expect(bridge.sendPoke(bridge.getConversation('1058754719'), 'uid-1715311957', 0))
      .rejects.toThrow('QQ poke count must be between 1 and 10')
    await expect(bridge.sendPoke(bridge.getConversation('1058754719'), 'uid-unknown', 1))
      .rejects.toThrow('could not be resolved to a UIN')
    await expect(bridge.sendPoke(bridge.getConversation('device:8:peer'), 'uid-1715311957', 1))
      .rejects.toThrow('only supported in friend and group conversations')
    expect(f.poke).not.toHaveBeenCalled()
  })

  it('maps poke, member changes, mute notices, and generic gray tips to service actions', async () => {
    const f = fixture()
    const record = (msgId: string, element: MsgRecord['elements'][number]): MsgRecord => ({
      ...f.message, msgId, msgSeq: '123', chatType: 2,
      peerUid: '1058754719', peerUin: '1058754719', peerName: 'Test Group', elements: [element],
    })
    f.msg.getLatestDbMsgs.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [
      record('poke', { elementType: 6, elementId: 'poke', faceElement: {
        faceIndex: 0, faceType: 5, spokeSummary: 'Alice戳了戳你',
      } }),
      record('json-poke', { elementType: 8, elementId: 'json-poke', grayTipElement: {
        jsonGrayTipElement: {
          busiId: '1061', recentAbstract: '',
          jsonStr: JSON.stringify({ items: [
            { type: 'qq', uid: 'self', nm: '' },
            { type: 'img' },
            { type: 'nor', txt: '戳了戳' },
            { type: 'qq', uid: 'bob', nm: 'Bob' },
            { type: 'nor', txt: '的猫耳' },
          ] }),
        },
      } }),
      record('join', { elementType: 8, elementId: 'join', grayTipElement: {
        groupElement: {
          type: 1, role: 0, groupName: '', memberUid: '', memberNick: '', memberRemark: '',
          adminUid: '', adminNick: '', adminRemark: '', memberAdd: {
            showType: 5,
            otherInviteOther: {
              inviter: { uid: 'alice', name: 'Alice' },
              invited: { uid: 'bob', name: 'Bob' },
            },
          },
        },
      } }),
      record('mute', { elementType: 8, elementId: 'mute', grayTipElement: {
        groupElement: {
          type: 8, role: 0, groupName: '', memberUid: '', memberNick: '', memberRemark: '',
          adminUid: '', adminNick: '', adminRemark: '', shutUp: {
            duration: '3661',
            admin: { uid: 'admin', card: '管理员', name: 'Admin', role: 3 },
            member: { uid: 'self', card: 'Self', name: 'Self', role: 2 },
          },
        },
      } }),
      record('json', { elementType: 8, elementId: 'json', grayTipElement: {
        jsonGrayTipElement: {
          recentAbstract: 'fallback',
          jsonStr: JSON.stringify({ items: [{ txt: '安全提醒：' }, { nm: '请修改密码' }] }),
        },
      } }),
      record('json-invite', { elementType: 8, elementId: 'json-invite', grayTipElement: {
        jsonGrayTipElement: {
          recentAbstract: 'fallback',
          jsonStr: JSON.stringify({ items: [
            { type: 'qq', uid: 'alice', nm: 'Alice' },
            { type: 'nor', txt: '邀请' },
            { type: 'qq', uid: 'bob', nm: 'Bob' },
            { type: 'nor', txt: '加入了群聊。' },
          ] }),
        },
      } }),
      record('generic', { elementType: 8, elementId: 'generic', grayTipElement: {
        walletGrayTipElement: { receiverRichContent: '你领取了红包' },
      } as unknown as NonNullable<MsgRecord['elements'][number]['grayTipElement']> }),
      record('xml', { elementType: 8, elementId: 'xml', grayTipElement: {
        xmlElement: {
          content: '<gtip><qq uin="alice" jp="123"/><nor txt="邀请"/><qq uin="bob" jp="456"/><nor txt="加入了群聊。"/></gtip>',
          members: new Map([['alice', 'Alice'], ['bob', 'Bob']]),
        },
      } }),
    ] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const messages = (await bridge.getHistory(bridge.getConversation('1058754719'))).messages
    expect(messages.map((message) => ({ parts: message.parts, serviceAction: message.serviceAction }))).toMatchObject([
      { parts: [], serviceAction: { type: 'custom', text: 'Alice戳了戳你' } },
      { parts: [], serviceAction: { type: 'custom', text: '你戳了戳Bob的猫耳' } },
      {
        parts: [],
        serviceAction: {
          type: 'members-joined', text: 'Alice邀请Bob加入了群聊。',
          members: [{ id: 'bob', name: 'Bob' }], actor: { id: 'alice', name: 'Alice' },
        },
      },
      { parts: [], serviceAction: { type: 'custom', text: '你被管理员禁言1小时1分钟1秒' } },
      { parts: [], serviceAction: { type: 'custom', text: '安全提醒：请修改密码' } },
      {
        parts: [],
        serviceAction: {
          type: 'members-joined', text: 'Alice邀请Bob加入了群聊。',
          members: [{ id: 'bob', name: 'Bob' }], actor: { id: 'alice', name: 'Alice' },
        },
      },
      { parts: [], serviceAction: { type: 'custom', text: '你领取了红包' } },
      {
        parts: [],
        serviceAction: {
          type: 'members-joined', text: 'Alice邀请Bob加入了群聊。',
          members: [{ id: 'bob', name: 'Bob' }], actor: { id: 'alice', name: 'Alice' },
        },
      },
    ])
    expect(messages[2]).toMatchObject({ senderId: 'alice', sender: { name: 'Alice' } })
    expect(messages.every((message) => message.telegramMessageId === undefined)).toBe(true)
  })

  it('maps every group join gray tip to a structured join service action', async () => {
    const f = fixture()
    const add = (msgId: string, memberAdd: NonNullable<NonNullable<NonNullable<MsgRecord['elements'][number]['grayTipElement']>['groupElement']>['memberAdd']>): MsgRecord => ({
      ...f.message, msgId, msgSeq: '456', chatType: 2,
      sendType: 0, senderUid: '0', senderUin: '0', sendNickName: '0',
      peerUid: '1058754719', peerUin: '1058754719', peerName: 'Test Group',
      elements: [{
        elementType: 8, elementId: msgId,
        grayTipElement: {
          groupElement: {
            type: 1, role: 0, groupName: '', memberUid: '', memberNick: '', memberRemark: '',
            adminUid: '', adminNick: '', adminRemark: '', memberAdd,
          },
        },
      }],
    })
    f.msg.getLatestDbMsgs.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [
      add('joined', { showType: 0, otherAdd: { uid: 'bob', name: 'Bob' } }),
      add('you-joined', { showType: 1 }),
      add('joined-by-other-qr', {
        showType: 2,
        otherAddByOtherQRCode: {
          inviter: { uid: 'alice', name: 'Alice' }, invited: { uid: 'carol', name: 'Carol' },
        },
      }),
      add('joined-by-your-qr', { showType: 3, otherAddByYourQRCode: { uid: 'carol', name: 'Carol' } }),
      add('you-joined-by-qr', { showType: 4, youAddByOtherQRCode: { uid: 'alice', name: 'Alice' } }),
      add('invited-other', {
        showType: 5,
        otherInviteOther: {
          inviter: { uid: 'alice', name: 'Alice' }, invited: { uid: 'bob', name: 'Bob' },
        },
      }),
      add('invited-you', { showType: 6, otherInviteYou: { uid: 'alice', name: 'Alice' } }),
      add('you-invited', { showType: 7, youInviteOther: { uid: 'bob', name: 'Bob' } }),
      add('already-member', { showType: 8 }),
      add('unnamed-member', { showType: 0, otherAdd: { uid: '', name: '' } }),
      add('unknown-variant', { showType: 9, otherAdd: { uid: 'bob', name: 'Bob' } }),
    ] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const messages = (await bridge.getHistory(bridge.getConversation('1058754719'))).messages
    expect(messages.map((message) => ({
      senderId: message.senderId,
      sender: message.sender?.name,
      serviceAction: message.serviceAction,
    }))).toEqual([
      {
        senderId: 'bob', sender: 'Bob',
        serviceAction: {
          type: 'members-joined', text: 'Bob加入了群聊。',
          members: [{ id: 'bob', name: 'Bob' }],
        },
      },
      {
        senderId: 'self', sender: 'Self',
        serviceAction: { type: 'members-joined', text: '你加入了群聊。', members: [{ id: 'self' }] },
      },
      {
        senderId: 'carol', sender: 'Carol',
        serviceAction: {
          type: 'members-joined', text: 'Carol通过扫描Alice分享的二维码加入了群聊。',
          members: [{ id: 'carol', name: 'Carol' }], actor: { id: 'alice', name: 'Alice' },
          viaInviteLink: true,
        },
      },
      {
        senderId: 'carol', sender: 'Carol',
        serviceAction: {
          type: 'members-joined', text: 'Carol通过扫描你分享的二维码加入了群聊。',
          members: [{ id: 'carol', name: 'Carol' }], actor: { id: 'self' },
          viaInviteLink: true,
        },
      },
      {
        senderId: 'self', sender: 'Self',
        serviceAction: {
          type: 'members-joined', text: '你通过扫描Alice分享的二维码加入了群聊。',
          members: [{ id: 'self' }], actor: { id: 'alice', name: 'Alice' },
          viaInviteLink: true,
        },
      },
      {
        senderId: 'alice', sender: 'Alice',
        serviceAction: {
          type: 'members-joined', text: 'Alice邀请Bob加入了群聊。',
          members: [{ id: 'bob', name: 'Bob' }], actor: { id: 'alice', name: 'Alice' },
        },
      },
      {
        senderId: 'alice', sender: 'Alice',
        serviceAction: {
          type: 'members-joined', text: 'Alice邀请你加入了群聊。',
          members: [{ id: 'self' }], actor: { id: 'alice', name: 'Alice' },
        },
      },
      {
        senderId: 'self', sender: 'Self',
        serviceAction: {
          type: 'members-joined', text: '你邀请Bob加入了群聊。',
          members: [{ id: 'bob', name: 'Bob' }], actor: { id: 'self' },
        },
      },
      {
        senderId: '0', sender: '0',
        serviceAction: { type: 'custom', text: '你已经是群成员了。' },
      },
      {
        senderId: '0', sender: '0',
        serviceAction: { type: 'custom', text: '有新成员加入了群聊。' },
      },
      {
        senderId: '0', sender: '0',
        serviceAction: { type: 'custom', text: 'Bob加入了群聊。' },
      },
    ])
    expect(messages.every((message) => message.telegramMessageId === undefined)).toBe(true)
  })

it('drops zero-peer sidecars while preserving the paired group service message', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const queue = bridge.subscribe()
    const events = queue[Symbol.asyncIterator]()

    const serviceMessage: MsgRecord = {
      ...f.message,
      msgId: 'group-service', msgSeq: '3890313', chatType: 2,
      sendType: 0,
      peerUid: '810303476', peerUin: '810303476', peerName: 'BeatSaber',
      senderUid: '0', senderUin: '0', sendNickName: '0',
      elements: [{
        elementType: 8, elementId: 'notice', grayTipElement: {
          proclamationElement: { isSetProclamation: 1 },
        },
      }],
    }
    const invalidSidecar: MsgRecord = {
      ...serviceMessage,
      msgId: 'group-service-sidecar', peerUid: '0', peerUin: '0', peerName: '0', elements: [],
    }

    f.emitReceived([invalidSidecar, serviceMessage])

    await expect(events.next()).resolves.toMatchObject({
      value: {
        type: 'message',
        conversation: { id: '810303476', title: 'BeatSaber' },
        message: {
          id: 'group-service', conversationId: '810303476',
          serviceAction: { type: 'custom', text: '群公告已更新' },
        },
      },
    })
    await expect(bridge.getDialogs()).resolves.toMatchObject({
      conversations: expect.not.arrayContaining([{ id: '0' }]),
    })
    bridge.unsubscribe(queue)
  })

  it('maps AV record elements to structured phone-call service actions', async () => {
    const f = fixture()
    f.message.elements = [{
      elementType: 21,
      elementId: 'av-record',
      avRecordElement: {
        type: 1, time: 'unknown', text: '通话未接听', mainType: 2, hasRead: false, extraType: 3,
      },
    }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'))).resolves.toMatchObject({
      messages: [{ parts: [], serviceAction: { type: 'phone-call' } }],
    })
  })

  it('deletes recalled messages by msgId for both recall callback shapes', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getHistory(bridge.getConversation('uid-1715311957'))
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitRecall(1, 'uid-1715311957', 'seq1')
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message-delete', messageIds: ['m1'] },
    })

    f.msg.getMsgsBySeqAndCount.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [{ ...f.message, msgId: 'm2', msgSeq: 'seq2' }],
    })
    f.emitRecall(1, 'uid-1715311957', 'seq2')
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message-delete', messageIds: ['m2'] },
    })
  })

  it('turns recalled gray-tip replacements into message-delete events', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getHistory(bridge.getConversation('uid-1715311957'))
    const events = bridge.subscribe()[Symbol.asyncIterator]()
    f.emitMessages([{ ...f.message, elements: [{
      elementType: 8,
      elementId: 'revoke',
      grayTipElement: {
        revokeElement: {
          operatorUid: 'self', origMsgSenderUid: 'self', isSelfOperate: true, wording: '',
        },
      },
    }] }])
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message-delete', messageIds: ['m1'] },
    })
  })

  it('deduplicates repeated native deletes by conversation and sorted message IDs until the TTL expires', async () => {
    const f = fixture()
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const bridge = new QQKernelBridge({ deleteDedupTtlMs: 100 })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const queue = bridge.subscribe()
    const events = queue[Symbol.asyncIterator]()

    for (let index = 0; index < 6; index++) {
      f.emitDelete(2, 'group-a', index % 2 ? ['message-b', 'message-a'] : ['message-a', 'message-b'])
    }
    const first = await events.next()
    expect(first).toMatchObject({ value: {
      type: 'message-delete', conversation: { id: 'group-a' }, messageIds: ['message-a', 'message-b'],
    } })
    const noReplay = bridge.subscribe(bridge.eventId(first.value!)!)
    expect(bridge.consumeReplayEvent(noReplay)).toBeUndefined()
    bridge.unsubscribe(noReplay)

    f.emitDelete(2, 'group-b', ['message-a', 'message-b'])
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message-delete', conversation: { id: 'group-b' } },
    })
    now += 101
    f.emitDelete(2, 'group-a', ['message-b', 'message-a'])
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message-delete', conversation: { id: 'group-a' } },
    })

    bridge.detach()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitDelete(2, 'group-a', ['message-a', 'message-b'])
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message-delete', conversation: { id: 'group-a' } },
    })
    bridge.unsubscribe(queue)
  })

  it('prepares trusted Silk PTT as stable OGG metadata and serves exact ranged bytes', async () => {
    const f = fixture()
    const root = await mkdtemp(join(tmpdir(), 'qqnt-voice-source-'))
    tempPaths.push(root)
    const wav = join(root, 'voice.wav')
    const silk = join(root, 'voice.silk')
    await execFileAsync('ffmpeg', ['-nostdin', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '0.04', wav])
    await encodePtt(wav, silk)
    f.message.elements = [{ elementType: 4, elementId: 'voice', pttElement: {
      duration: 1, fileName: 'voice.silk', filePath: silk, fileSize: String((await readFile(silk)).length),
    } }]
    const bridge = new QQKernelBridge({ tempPath: join(root, 'cache-root') })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: root })

    const history = await bridge.getHistory(bridge.getConversation('uid-1715311957'))
    const part = history.messages[0]!.parts[0]
    expect(part?.type).toBe('media')
    if (!part || part.type !== 'media') throw new Error('expected prepared voice media')
    expect(part.media).toMatchObject({ voice: true, name: 'voice.ogg', mimeType: 'audio/ogg', duration: 1 })
    expect(part.media.size).toBeGreaterThan(0)
    expect(part.media.locator).toMatchObject({ kind: 'voice', sourcePath: silk, fileSize: String(part.media.size) })
    const opened = await bridge.openMedia(part.media.locator, { offset: 1, limit: 4 })
    expect(opened).toMatchObject({ mimeType: 'audio/ogg', size: part.media.size, offset: 1, length: 4 })
    expect(await readStream(opened!.stream)).toEqual((await readFile(part.media.locator.filePath!)).subarray(1, 5))
  })

  it('recreates a cleared voice cache from an unchanged persisted locator source', async () => {
    const f = fixture()
    const root = await mkdtemp(join(tmpdir(), 'qqnt-voice-reopen-'))
    tempPaths.push(root)
    const wav = join(root, 'voice.wav')
    const silk = join(root, 'voice.silk')
    await execFileAsync('ffmpeg', ['-nostdin', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '0.04', wav])
    await encodePtt(wav, silk)
    f.message.elements = [{ elementType: 4, elementId: 'voice', pttElement: {
      duration: 1, fileName: 'voice.silk', filePath: silk, fileSize: String((await readFile(silk)).length),
    } }]
    const options = { selfUin: '10000', selfUid: 'self', userPath: root }
    const bridge = new QQKernelBridge({ tempPath: join(root, 'cache-root') })
    bridge.attach(f.kernel, f.session, options)
    const part = (await bridge.getHistory(bridge.getConversation('uid-1715311957'))).messages[0]!.parts[0]
    if (!part || part.type !== 'media') throw new Error('expected prepared voice media')
    const locator = { ...part.media.locator }
    const firstPath = locator.filePath
    bridge.detach()
    bridge.attach(f.kernel, f.session, options)

    const opened = await bridge.openMedia(locator)
    expect(opened).toMatchObject({ mimeType: 'audio/ogg', size: part.media.size })
    expect(locator.filePath).toBe(firstPath)
    const bytes = await readStream(opened!.stream)
    expect(bytes).toHaveLength(part.media.size!)
    expect(bytes).not.toEqual(await readFile(silk))

    bridge.detach()
    await writeFile(silk, Buffer.from('changed'))
    bridge.attach(f.kernel, f.session, options)
    await expect(bridge.openMedia(locator)).resolves.toBeUndefined()
  })

  it('requests native PTT transcription and waits for the refreshed text', async () => {
    const f = fixture()
    const initial = { elementType: 4, elementId: 'voice-to-text', pttElement: {
      duration: 1, fileName: 'voice.silk', filePath: '', fileSize: '8', canConvert2Text: true,
    } }
    const translated = { ...initial, pttElement: { ...initial.pttElement, text: '识别结果' } }
    f.message.elements = [initial]
    f.msg.getMsgsByMsgId
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [{ ...f.message, elements: [translated] }] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.transcribeVoice({
      messageId: f.message.msgId, elementId: 'voice-to-text', chatType: 1,
      peerUid: f.message.peerUid, kind: 'voice', fileName: 'voice.ogg',
    })).resolves.toBe('识别结果')
    expect(f.msg.translatePtt2Text).toHaveBeenCalledWith(
      f.message.msgId,
      expect.objectContaining({ chatType: 1, peerUid: f.message.peerUid }),
      expect.objectContaining({ elementId: 'voice-to-text', pttElement: initial.pttElement }),
    )
  })

  it('renders missing, untrusted, and symlink-escaped PTT paths as text fallbacks', async () => {
    const f = fixture()
    const root = await mkdtemp(join(tmpdir(), 'qqnt-voice-trusted-'))
    const outside = await mkdtemp(join(tmpdir(), 'qqnt-voice-outside-'))
    tempPaths.push(root, outside)
    const outsidePath = join(outside, 'voice.silk')
    const linkPath = join(root, 'escaped.silk')
    await writeFile(outsidePath, Buffer.from('not trusted'))
    await symlink(outsidePath, linkPath)
    f.message.elements = [
      { elementType: 4, elementId: 'missing', pttElement: { duration: 1, filePath: join(root, 'missing.silk') } },
      { elementType: 4, elementId: 'outside', pttElement: { duration: 2, filePath: outsidePath } },
      { elementType: 4, elementId: 'escape', pttElement: { duration: 3, filePath: linkPath } },
    ]
    const bridge = new QQKernelBridge({ tempPath: join(root, 'cache-root') })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: root })

    const history = await bridge.getHistory(bridge.getConversation('uid-1715311957'))
    expect(history.messages[0]!.parts).toEqual([
      { type: 'text', text: '[语音 1秒]' },
      { type: 'text', text: '[语音 2秒]' },
      { type: 'text', text: '[语音 3秒]' },
    ])
  })

  it('downloads a missing native PTT before projecting it as playable voice media', async () => {
    const f = fixture()
    const root = await mkdtemp(join(tmpdir(), 'qqnt-voice-download-'))
    tempPaths.push(root)
    const wav = join(root, 'voice.wav')
    const silk = join(root, 'voice.silk')
    await execFileAsync('ffmpeg', ['-nostdin', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '0.04', wav])
    await encodePtt(wav, silk)
    f.message.elements = [{ elementType: 4, elementId: 'remote-voice', pttElement: {
      duration: 1, fileName: 'voice.silk', filePath: '', fileUuid: 'voice-uuid',
      fileSize: String((await stat(silk)).size),
    } }]
    f.msg.downloadRichMedia = vi.fn((request) => {
      queueMicrotask(() => void copyFile(silk, request.filePath))
    })
    const bridge = new QQKernelBridge({ tempPath: join(root, 'cache-root') })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: root })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'))).resolves.toMatchObject({
      messages: [{ parts: [{ type: 'media', media: {
        voice: true, mimeType: 'audio/ogg', duration: 1,
      } }] }],
    })
    expect(f.msg.downloadRichMedia).toHaveBeenCalledWith(expect.objectContaining({
      msgId: 'm1', peerUid: 'uid-1715311957', chatType: 1,
      elementId: 'remote-voice', downloadType: 1,
    }))
  })

  it('falls back from an invalid trusted PTT and removes failed conversion artifacts', async () => {
    const f = fixture()
    const root = await mkdtemp(join(tmpdir(), 'qqnt-voice-invalid-'))
    tempPaths.push(root)
    const invalid = join(root, 'invalid.silk')
    await writeFile(invalid, Buffer.from('not-a-voice'))
    f.message.elements = [{ elementType: 4, elementId: 'voice', pttElement: {
      duration: 4, fileName: 'invalid.silk', filePath: invalid, fileSize: '11',
    } }]
    const bridge = new QQKernelBridge({ tempPath: join(root, 'cache-root') })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: root })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'))).resolves.toMatchObject({
      messages: [{ parts: [{ type: 'text', text: '[语音 4秒]' }] }],
    })
    await expect(readdir(join(root, 'cache-root', 'voice-cache'))).resolves.toEqual([])
  })

  it('rejects oversized inbound PTT before decoding or fallback transcoding', async () => {
    const f = fixture()
    const root = await mkdtemp(join(tmpdir(), 'qqnt-voice-oversized-'))
    tempPaths.push(root)
    const oversized = join(root, 'oversized.silk')
    await writeFile(oversized, Buffer.alloc(0))
    await truncate(oversized, 32 * 1024 * 1024 + 1)
    f.message.elements = [{ elementType: 4, elementId: 'voice', pttElement: {
      duration: 4, fileName: 'oversized.silk', filePath: oversized, fileSize: String(32 * 1024 * 1024 + 1),
    } }]
    const bridge = new QQKernelBridge({ tempPath: join(root, 'cache-root') })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: root })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'))).resolves.toMatchObject({
      messages: [{ parts: [{ type: 'text', text: '[语音 4秒]' }] }],
    })
    await expect(readdir(join(root, 'cache-root', 'voice-cache'))).resolves.toEqual([])
  })

  it('rejects voice manifests with an unsupported reply sequence before accepting bytes', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await expect(bridge.send({
      conversationId: 'uid-1715311957', replyToSequence: '42',
      media: [{ kind: 'voice' as const, name: 'voice.ogg' }],
    }, Readable.from(Uint8Array.of(1)))).rejects.toThrow('voice messages must contain exactly one voice item')
    expect(f.msg.sendMsg).not.toHaveBeenCalled()
  })

  it('sends one OGG voice item through the native PTT element with seconds duration', async () => {
    const f = fixture()
    const root = await mkdtemp(join(tmpdir(), 'qqnt-voice-send-'))
    tempPaths.push(root)
    const ogg = join(root, 'voice.ogg')
    const stagedSilk = join(root, 'qq-media', 'voice.silk')
    await mkdir(dirname(stagedSilk), { recursive: true })
    await execFileAsync('ffmpeg', ['-nostdin', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '0.04', ogg])
    f.msg.getRichMediaFilePathForGuild.mockImplementationOnce((file) => {
      expect(file).toMatchObject({
        md5HexStr: expect.stringMatching(/^[0-9a-f]{32}$/),
        fileName: expect.stringMatching(/\.silk$/),
        elementType: 4,
        elementSubType: 0,
        thumbSize: 0,
        needCreate: true,
        downloadType: 1,
        file_uuid: '',
      })
      return stagedSilk
    })
    f.msg.sendMsg.mockImplementationOnce(async (id, peer, elements) => {
      expect(id).toBe('0')
      expect(peer).toMatchObject({ chatType: 1, peerUid: 'uid-1715311957', guildId: 'generated-m1' })
      const ptt = elements[0]?.pttElement
      expect(ptt).toMatchObject({
        fileName: expect.stringMatching(/\.silk$/),
        filePath: stagedSilk,
        md5HexStr: expect.stringMatching(/^[0-9a-f]{32}$/),
        fileSize: expect.stringMatching(/^[1-9]\d*$/),
        duration: expect.any(Number),
        formatType: 1,
        voiceType: 1,
        voiceChangeType: 0,
        canConvert2Text: true,
        waveAmplitudes: expect.any(Array),
        fileSubId: '',
        playState: 1,
        autoConvertText: 1,
        storeID: 0,
        otherBusinessInfo: { aiVoiceType: 0 },
      })
      expect((await readFile(ptt!.filePath!)).length).toBe(Number(ptt!.fileSize))
      queueMicrotask(() => f.emitSent({ ...f.message, sendStatus: 2, elements: [{
        elementType: 4, elementId: 'voice', pttElement: { filePath: ptt!.filePath, fileName: 'voice.silk', fileSize: '1', duration: ptt!.duration },
      }] }))
      return { result: 0, errMsg: '' }
    })
    const bridge = new QQKernelBridge({ tempPath: join(root, 'cache-root') })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: root })

    const sent = await bridge.send({
      conversationId: 'uid-1715311957', media: [{ kind: 'voice', name: 'voice.ogg', mimeType: 'audio/ogg' }],
    }, Readable.from(await readFile(ogg)))
    expect(f.msg.generateMsgUniqueId).toHaveBeenCalledWith(1, expect.stringMatching(/^\d+$/))
    expect(f.msg.sendMsg).toHaveBeenCalledOnce()
    const voice = sent.parts.find((part) => part.type === 'media' && part.media.voice)
    expect(voice).toBeDefined()
    if (!voice || voice.type !== 'media') throw new Error('expected prepared sent voice media')
    const voiceFilePath = voice.media.locator.filePath
    if (!voiceFilePath) throw new Error('expected prepared sent voice path')
    expect(voiceFilePath.replaceAll('\\', '/')).toMatch(/voice-cache\/[^/]+\.ogg$/)
    expect(voiceFilePath).not.toMatch(/\.silk$/)
    const opened = await bridge.openMedia(voice.media.locator)
    expect(opened).toMatchObject({ mimeType: 'audio/ogg', size: voice.media.size })
    const bytes = await readStream(opened!.stream)
    expect(bytes).toEqual(await readFile(voiceFilePath))
    expect(bytes).toHaveLength(voice.media.size!)
  })

  it('hides recalled records, maps native videos, and renders unsupported elements as text fallbacks', async () => {
    const f = fixture()
    const videoThumbnailDir = await mkdtemp(join(tmpdir(), 'qqnt-video-thumb-'))
    const videoThumbnailPath = join(videoThumbnailDir, 'preview.jpg')
    await writeFile(videoThumbnailPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    f.msg.getLatestDbMsgs.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [
        { ...f.message, msgId: 'recalled', elements: [{
          elementType: 8, elementId: 'revoke', grayTipElement: { revokeElement: {
            operatorUid: 'peer', origMsgSenderUid: 'peer', isSelfOperate: false, wording: '',
          } },
        }] },
        { ...f.message, msgId: 'fallbacks', elements: [
          { elementType: 4, elementId: 'voice', pttElement: { duration: 3, text: '转写内容' } },
          { elementType: 5, elementId: 'video', videoElement: {
            filePath: '/missing/clip.mp4', fileName: 'clip.mp4', fileTime: 4,
            fileFormat: 2, fileSize: '1048576', thumbWidth: 1280, thumbHeight: 720,
            fileWidth: 1920, fileHeight: 1080,
            thumbSize: 4, thumbMd5: 'thumb-md5', thumbPath: new Map([[0, videoThumbnailPath]]),
            videoMd5: 'video-md5', fileUuid: 'video-uuid', fileSubId: 'video-sub-id', fileBizId: 4601,
            sourceVideoCodecFormat: 1,
          } },
          { elementType: 10, elementId: 'ark', arkElement: {
            bytesData: JSON.stringify({ meta: { news: { title: '卡片标题' } } }),
          } },
          { elementType: 14, elementId: 'markdown', markdownElement: { content: '**Markdown**' } },
          { elementType: 14, elementId: 'keyboard', inlineKeyboardElement: {
            botAppid: '1024', rows: [{ buttons: [{
              id: 'confirm', label: '确认', visitedLabel: '已确认', style: 2, type: 1,
              clickLimit: 1, unsupportTips: '', data: 'confirm:42', atBotShowChannelList: false,
              permissionType: 2, specifyRoleIds: [], specifyTinyids: [],
            }] }],
          } },
          { elementType: 999, elementId: 'unknown' },
        ] },
      ],
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const history = await bridge.getHistory(bridge.getConversation('uid-1715311957'))
    expect(history.messages).toHaveLength(1)
    expect(history.messages[0]).toMatchObject({ id: 'fallbacks', parts: [
      { type: 'text', text: '[语音 3秒]' },
      { type: 'media', media: {
        id: 'video', kind: 'file', name: 'clip.mp4', mimeType: 'video/mp4',
        size: 1048576, width: 1920, height: 1080, duration: 4,
        preview: {
          mimeType: 'image/jpeg', size: 4, width: 1280, height: 720,
          locator: {
            messageId: 'fallbacks', elementId: 'video', chatType: 1, peerUid: 'uid-1715311957',
            kind: 'image', fileName: 'preview.jpg',
            fileSize: '4', filePath: videoThumbnailPath, md5: '7468756d622d6d6435',
          },
        },
        locator: {
          messageId: 'fallbacks', elementId: 'video', chatType: 1, peerUid: 'uid-1715311957',
          kind: 'file', fileName: 'clip.mp4', fileSize: '1048576', filePath: '/missing/clip.mp4',
          fileUuid: 'video-uuid', fileSubId: 'video-sub-id', fileBizId: 4601, md5: '766964656f2d6d6435',
          videoCodecFormat: 1,
        },
      } },
      { type: 'card', card: { kind: 'application', title: '卡片标题' } },
      { type: 'markdown', content: '**Markdown**' },
      { type: 'inline-keyboard', keyboard: { botAppid: '1024', rows: [{ buttons: [{ id: 'confirm', label: '确认' }] }] } },
      { type: 'text', text: '[暂不支持的消息 999]' },
    ] })
    await rm(videoThumbnailDir, { recursive: true, force: true })
  })

  it('clicks native inline keyboard buttons with the message sequence', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const result = await bridge.clickInlineKeyboardButton(
      bridge.getConversation('uid-1715311957'), 'm1', 'confirm', 'confirm:42', '1024',
    )

    expect(result).toMatchObject({ status: 0, promptText: '操作成功' })
    expect(f.msg.clickInlineKeyboardButton).toHaveBeenCalledWith({
      guildId: '', peerId: 'uid-1715311957', botAppid: '1024', msgSeq: 'seq1',
      buttonId: 'confirm', callback_data: 'confirm:42', dmFlag: 1, chatType: 1,
    })
  })

  it('parses legacy and current mini-app Ark payloads into structured cards', async () => {
    const f = fixture()
    f.message.elements = [{
      elementType: 10, elementId: 'legacy-mini-app', arkElement: { bytesData: JSON.stringify({
        app: 'com.tencent.miniapp_01', prompt: '[QQ小程序] 腾讯文档',
        meta: { detail_1: {
          title: '腾讯文档', desc: '项目排期',
          url: 'mqqapi://miniapp/open?appid=1108338344',
          qqdocurl: 'https://docs.qq.com/sheet/example',
        } },
      }) },
    }, {
      elementType: 10, elementId: 'rich-mini-app', arkElement: { bytesData: JSON.stringify({
        app: 'com.tencent.miniapp.lua', meta: { miniapp: {
          source: '示例小程序', title: '分享标题', desc: '分享描述',
          jumpUrl: 'https://m.q.qq.com/a/s/example',
          pcJumpUrl: 'https://m.q.qq.com/a/s/example',
        } },
      }) },
    }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'))).resolves.toMatchObject({
      messages: [{ parts: [{ type: 'card', card: {
        kind: 'mini-app', source: '腾讯文档', title: '项目排期',
        url: 'https://docs.qq.com/sheet/example',
      } }, { type: 'card', card: {
        kind: 'mini-app', source: '示例小程序', title: '分享标题', description: '分享描述',
        url: 'https://m.q.qq.com/a/s/example',
      } }] }],
    })
  })

  it('parses location-share Ark cards with coordinates', async () => {
    // Payload shape captured from a live com.tencent.map LocationShare card.
    const f = fixture()
    f.message.elements = [{
      elementType: 10, elementId: 'location', arkElement: { bytesData: JSON.stringify({
        app: 'com.tencent.map', prompt: '[位置]如家精选酒店(上海陆家嘴羽山路源深体育中心地铁站店)',
        meta: { 'Location.Search': {
          name: '如家精选酒店(上海陆家嘴羽山路源深体育中心地铁站店)',
          address: '上海市浦东新区羽山路166号',
          lat: '31.230254', lng: '121.539386',
        } },
      }) },
    }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'))).resolves.toMatchObject({
      messages: [{ parts: [{ type: 'card', card: {
        kind: 'location',
        title: '如家精选酒店(上海陆家嘴羽山路源深体育中心地铁站店)',
        description: '上海市浦东新区羽山路166号',
        location: { lat: 31.230254, lng: 121.539386 },
        raw: { app: 'com.tencent.map', meta: { 'Location.Search': { lat: '31.230254' } } },
      } }] }],
    })
  })

  it('parses official group-invite Ark cards with their join parameters', async () => {
    // Payload shape captured from a live qun.invite card; ids sanitized.
    const f = fixture()
    f.message.elements = [{
      elementType: 10, elementId: 'group-invite', arkElement: { bytesData: JSON.stringify({
        app: 'com.tencent.tuwen.lua', bizsrc: 'qun.invite', prompt: '[链接]邀请你加入群聊',
        meta: { news: {
          title: '邀请你加入群聊',
          desc: '邀请你加入群聊“测试群聊”，进入可查看详情。',
          tag: '邀请加群',
          jumpUrl: 'mqqapi://group/invite_join?src_type=internal&version=1&groupcode=123456789&msgseq=1791449541900000&groupname=%e6%b5%8b%e8%af%95%e7%be%a4%e8%81%8a&senderuin=10001&receiveruin=10002',
          preview: 'https://p.qlogo.cn/gh/123456789/123456789/?t=1791449541',
        } },
      }) },
    }, {
      elementType: 10, elementId: 'group-invite-malformed', arkElement: { bytesData: JSON.stringify({
        app: 'com.tencent.tuwen.lua', bizsrc: 'qun.invite',
        meta: { news: { title: '邀请你加入群聊', jumpUrl: 'mqqapi://group/invite_join?groupcode=123456789' } },
      }) },
    }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'))).resolves.toMatchObject({
      messages: [{ parts: [{ type: 'card', card: {
        kind: 'application', source: '邀请加群', title: '邀请你加入群聊',
        description: '邀请你加入群聊“测试群聊”，进入可查看详情。\n群号 123456789',
        thumbnailUrl: 'https://p.qlogo.cn/gh/123456789/123456789/?t=1791449541',
        groupInvite: { groupCode: '123456789', msgSeq: '1791449541900000' },
      } }, { type: 'card', card: {
        kind: 'application', title: '邀请你加入群聊',
      } }] }],
    })
    const malformed = await bridge.getHistory(bridge.getConversation('uid-1715311957'))
    expect(malformed.messages[0]?.parts[1]?.type === 'card'
      && malformed.messages[0]?.parts[1]?.card.groupInvite).toBeUndefined()
  })

  it('accepts a group-invite card through operateSysNotify', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.acceptGroupInvite({ groupCode: '123456789', msgSeq: '1791449541900000' }))
      .resolves.toBeUndefined()
    expect(f.group.operateSysNotify).toHaveBeenCalledWith(false, {
      operateType: 1,
      targetMsg: { seq: '1791449541900000', type: 1, groupCode: '123456789', postscript: ' ' },
    })
    // 开启审核的群返回非 0 但邀请已提交，不能当作失败。
    f.group.operateSysNotify.mockResolvedValueOnce({ result: 1, errMsg: 'pending review' })
    await expect(bridge.acceptGroupInvite({ groupCode: '123456789', msgSeq: '1791449541900001' }))
      .resolves.toBeUndefined()
    await expect(bridge.acceptGroupInvite({ groupCode: 'abc', msgSeq: '123' })).rejects.toThrow('invalid group invite')
  })

  it('drops blank placeholder siblings of invite cards in history and live pushes', async () => {
    const f = fixture()
    const inviteCard: MsgRecord = {
      ...f.message,
      msgId: 'invite-card', msgSeq: '716', chatType: 1, sendType: 0,
      peerUid: 'u_4urhkgTuiHeLXktAGtN73Q', peerUin: '3402182471',
      elements: [{ elementType: 10, elementId: 'ark', arkElement: { bytesData: JSON.stringify({
        app: 'com.tencent.tuwen.lua', bizsrc: 'qun.invite', prompt: '[链接]邀请你加入群聊',
        meta: { news: {
          title: '邀请你加入群聊', desc: '邀请你加入群聊“测试群聊”，进入可查看详情。', tag: '邀请加群',
          jumpUrl: 'mqqapi://group/invite_join?groupcode=123456789&msgseq=1791449541900000',
          preview: 'https://p.qlogo.cn/gh/123456789/123456789/?t=1',
        } },
      }) } }],
    }
    const blankSibling: MsgRecord = { ...inviteCard, msgId: 'invite-blank', msgSeq: '717', elements: [] }
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [blankSibling, inviteCard] })

    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const history = await bridge.getHistory(bridge.getConversation('u_4urhkgTuiHeLXktAGtN73Q'))
    expect(history.messages.map((message) => message.id)).toEqual(['invite-card'])

    const queue = bridge.subscribe()
    const events = queue[Symbol.asyncIterator]()
    f.emitReceived([{ ...blankSibling, msgId: 'invite-blank-live', msgSeq: '718' }])
    const live = await Promise.race([
      events.next().then((result) => result.done ? 'ended' : result.value),
      new Promise((resolve) => setTimeout(() => resolve('none'), 25)),
    ])
    expect(live).toBe('none')
    bridge.unsubscribe(queue)
  })

  it('renders QQ group announcement shares as their decoded announcement text', async () => {
    const f = fixture()
    const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64')
    f.message.elements = [{
      elementType: 10, elementId: 'announcement', arkElement: { bytesData: JSON.stringify({
        app: 'com.tencent.mannounce', view: 'main', ver: '1.0.0.43', prompt: '[群公告]',
        meta: { mannounce: {
          encode: 1, title: encode('群公告'),
          text: encode('本周六晚八点开团\r\n请提前准备好干员'), cr: 1, fr: 1, tw: 1,
        } },
      }) },
    }, {
      elementType: 10, elementId: 'plain-announcement', arkElement: { bytesData: JSON.stringify({
        app: 'com.tencent.mannounce', meta: { mannounce: { title: '入群须知', text: '禁止刷屏' } },
      }) },
    }, {
      elementType: 10, elementId: 'empty-announcement', arkElement: { bytesData: JSON.stringify({
        app: 'com.tencent.mannounce', meta: { mannounce: { encode: 1, title: '', text: '' } },
      }) },
    }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const history = await bridge.getHistory(bridge.getConversation('uid-1715311957'))
    expect(history.messages[0]?.parts).toEqual([
      { type: 'text', text: '[群公告]\n本周六晚八点开团\n请提前准备好干员' },
      { type: 'text', text: '[入群须知]\n禁止刷屏' },
      { type: 'text', text: '[群公告]' },
    ])
  })

  it('parses generic Ark shares and legacy XML structure messages into structured cards', async () => {
    const f = fixture()
    f.message.elements = [{
      elementType: 10, elementId: 'news-card', arkElement: { bytesData: JSON.stringify({
        app: 'com.tencent.structmsg', prompt: '[分享] 新闻', meta: { news: {
          tag: '示例资讯', title: '结构化分享标题', desc: '结构化分享摘要',
          jumpUrl: 'https://example.com/articles/42',
          preview: 'https://cdn.example.com/cover.jpg',
        } },
      }) },
    }, {
      elementType: 12, elementId: 'xml-card', structMsgElement: { xmlContent:
        '<msg serviceID="1" brief="[分享] XML 摘要" url="https://example.com/xml">'
        + '<item><picture cover="https://cdn.example.com/xml.jpg"/>'
        + '<title><![CDATA[XML 分享标题]]></title><summary>XML 分享描述</summary></item>'
        + '<source name="XML 来源"/></msg>',
      },
    }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'))).resolves.toMatchObject({
      messages: [{ parts: [{ type: 'card', card: {
        kind: 'link', source: '示例资讯', title: '结构化分享标题', description: '结构化分享摘要',
        url: 'https://example.com/articles/42', thumbnailUrl: 'https://cdn.example.com/cover.jpg',
      } }, { type: 'card', card: {
        kind: 'link', source: 'XML 来源', title: 'XML 分享标题', description: 'XML 分享描述',
        url: 'https://example.com/xml', thumbnailUrl: 'https://cdn.example.com/xml.jpg',
      } }] }],
    })
  })

  it('uses one batch unread lookup and loads only the opened chat around its unread boundary', async () => {
    const f = fixture()
    const previous = { ...f.message, msgId: 'm0', msgSeq: 'seq0', msgTime: '1799999999' }
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0,
      errMsg: '',
      relation: [{
        chatType: 1, peerUid: 'uid-1715311957', peerUin: '1715311957', peerName: 'xuuuuan',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'm1', msgTime: '1800000000',
        senderUid: 'uid-1715311957', senderUin: '1715311957',
        abstractContent: [{ elementType: 1, content: 'hello preview' }],
      }],
    })
    f.msg.getABatchOfContactMsgBoxInfo.mockResolvedValueOnce({
      result: 0,
      errMsg: '',
      contactMsgBoxInfos: [{
        contact: { chatType: 1, peerUid: 'uid-1715311957', guildId: '' },
        firstUnreadMsgInfo: { msgSeq: 'seq1', msgTime: '1800000000' },
        unreadCnt: '7',
      }],
    })
    f.msg.getMsgsBySeqAndCount
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [previous, f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [f.message] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const dialogs = await bridge.getDialogs()

    expect(dialogs.conversations[0]).toMatchObject({
      unreadCount: 7,
      firstUnread: { msgSeq: 'seq1', msgTime: '1800000000' },
    })
    expect(dialogs.conversations[0].readInboxMaxMessage).toBeUndefined()
    expect(f.msg.getABatchOfContactMsgBoxInfo).toHaveBeenCalledOnce()
    expect(f.msg.getMsgsBySeqAndCount).not.toHaveBeenCalled()

    await bridge.getHistory(dialogs.conversations[0])

    expect(f.msg.getMsgsBySeqAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: 'uid-1715311957' }),
      'seq1',
      26,
      true,
      false,
    )
    expect(f.msg.getMsgsBySeqAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: 'uid-1715311957' }),
      'seq1',
      26,
      false,
      false,
    )
    expect((await bridge.getDialogs()).conversations[0]).toMatchObject({
      readInboxMaxMessage: { id: 'm0', msgSeq: 'seq0' },
    })
    expect(f.msg.getABatchOfContactMsgBoxInfo).toHaveBeenCalledOnce()
  })

  it('opens an unanchored latest page at the newest message instead of the unread boundary', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0,
      errMsg: '',
      relation: [{
        chatType: 1, peerUid: 'uid-1715311957', peerUin: '1715311957', peerName: 'xuuuuan',
        remark: '', avatarUrl: '', unreadCnt: '7', msgId: 'm1', msgTime: '1800000000',
        senderUid: 'uid-1715311957', senderUin: '1715311957',
        abstractContent: [{ elementType: 1, content: 'hello preview' }],
      }],
    })
    f.msg.getABatchOfContactMsgBoxInfo.mockResolvedValueOnce({
      result: 0,
      errMsg: '',
      contactMsgBoxInfos: [{
        contact: { chatType: 1, peerUid: 'uid-1715311957', guildId: '' },
        firstUnreadMsgInfo: { msgSeq: 'seq1', msgTime: '1800000000' },
        unreadCnt: '7',
      }],
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const [conversation] = (await bridge.getDialogs()).conversations
    expect(conversation.firstUnread).toEqual({ msgSeq: 'seq1', msgTime: '1800000000' })

    const page = await bridge.getHistory(conversation, { latest: true, limit: 2 })

    expect(f.msg.getMsgsBySeqAndCount).not.toHaveBeenCalled()
    expect(f.msg.getLatestDbMsgs).toHaveBeenCalledWith(expect.objectContaining({ peerUid: 'uid-1715311957' }), 2)
    expect(page.messages.map((message) => message.id)).toEqual([f.message.msgId])
  })

  it('uses single forward for one source message and merged forward for multiple messages', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getDialogs()
    const conversation = bridge.getConversation('uid-1715311957')
    const optimisticForward = {
      ...f.message, msgId: 'forwarded-1', msgTime: String(Math.floor(Date.now() / 1000)),
      msgSeq: '463083', sendStatus: 1,
      elements: [{ elementType: 1, elementId: 'forwarded-text', textElement: { content: 'forwarded' } }],
    }
    const forwarded = { ...optimisticForward, msgSeq: '463084', sendStatus: 2 }
    f.msg.getLatestDbMsgs
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [optimisticForward, f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [forwarded, f.message] })
    f.msg.forwardMsg.mockImplementationOnce(async () => {
      await f.emitSent(optimisticForward)
      return { result: 0, errMsg: '', detailErr: new Map() }
    })
    const singleEvents = bridge.subscribe()[Symbol.asyncIterator]()
    await expect(bridge.forwardMessages(
      conversation, ['m1'], conversation, false, 'relay-forward-1',
    )).resolves.toMatchObject([
      {
        id: 'forwarded-1', msgSeq: '463084',
        originRequestId: 'relay-forward-1',
        parts: [{ type: 'text', text: 'forwarded' }],
      },
    ])
    await expect(singleEvents.next()).resolves.toMatchObject({ value: {
      type: 'message',
      message: { id: 'forwarded-1', originRequestId: 'relay-forward-1', outgoing: true },
    } })
    expect(f.msg.forwardMsg).toHaveBeenCalledWith(['m1'], expect.anything(), [expect.anything()], expect.any(Map))

    const merged = {
      ...forwarded, msgId: 'merged-1', msgType: 11, subMsgType: 7,
      elements: [{
        elementType: 10, elementId: 'merged',
        arkElement: { bytesData: JSON.stringify({
          app: 'com.tencent.multimsg', prompt: 'Alice & Bob 的聊天记录',
          meta: { detail: { news: [{ text: 'Alice: hello' }, { text: 'Bob: world' }] } },
        }) },
      }],
    }
    const placeholder = {
      ...merged,
      msgType: 2, subMsgType: 0,
      elements: [{
        elementType: 1, elementId: 'merged-placeholder', textElement: { content: '[聊天记录]' },
      }],
    }
    const accepted = { ...merged, sendStatus: 1 }
    const events = bridge.subscribe()[Symbol.asyncIterator]()
    f.msg.getLatestDbMsgs
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [forwarded, f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [placeholder, forwarded, f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [accepted, forwarded, f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [merged, forwarded, f.message] })
    f.msg.getMsgsByMsgId.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [f.message, { ...f.message, msgId: 'm2', sendNickName: 'Alice' }],
    })
    f.msg.multiForwardMsgWithComment.mockImplementationOnce(async () => {
      f.emitSent(placeholder)
      queueMicrotask(() => f.emitMessages([merged]))
      return { result: 0, errMsg: '' }
    })
    await expect(bridge.forwardMessages(conversation, ['m1', 'm2'], conversation, true)).resolves.toMatchObject([
      { id: 'merged-1', parts: [{
        type: 'multi-forward', title: 'Alice & Bob 的聊天记录',
        preview: 'Alice: hello\nBob: world',
        locator: { conversationId: 'uid-1715311957', rootMessageId: 'merged-1' },
      }] },
    ])
    await expect(events.next()).resolves.toMatchObject({ value: {
      type: 'message', message: { id: 'merged-1', parts: [{ type: 'multi-forward' }] },
    } })
    expect(f.msg.multiForwardMsgWithComment).toHaveBeenCalledWith([
      { msgId: 'm1', senderShowName: 'Self' },
      { msgId: 'm2', senderShowName: 'Alice' },
    ], expect.anything(), expect.anything(), [], expect.any(Map))
    expect(f.msg.multiForwardMsg).not.toHaveBeenCalled()

    const nested = {
      ...f.message, msgId: 'nested-1', chatType: 1, peerUid: 'archived-direct-peer',
      elements: [{
        elementType: 16, elementId: 'nested',
        multiForwardMsgElement: {
          fileName: '嵌套聊天记录', resId: 'nested-res',
          xmlContent: '<msg><item><summary><![CDATA[Carol: 图片\nDave: 收到]]></summary></item></msg>',
        },
      }],
    }
    f.msg.getMultiMsg.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [nested] })
    await expect(bridge.getMultiForwardMessages({
      conversationId: 'uid-1715311957', rootMessageId: 'merged-1',
    })).resolves.toMatchObject([{
      id: 'nested-1', parts: [{
        type: 'multi-forward', title: '嵌套聊天记录',
        preview: 'Carol: 图片\nDave: 收到',
        locator: {
          // Nested archive records retain their original peer. The locator must
          // keep using the physical conversation that contains the outer card.
          conversationId: 'uid-1715311957', rootMessageId: 'merged-1', parentMessageId: 'nested-1',
        },
      }],
    }])
    expect(f.msg.getMultiMsg).toHaveBeenCalledWith(expect.anything(), 'merged-1', 'merged-1')

    f.msg.getMultiMsg
      .mockResolvedValueOnce({ result: 4, errMsg: 'Data Not Existed!', msgList: [] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [nested] })
    await expect(bridge.getMultiForwardMessages({
      conversationId: 'uid-1715311957', rootMessageId: 'merged-1', parentMessageId: 'nested-1',
    })).resolves.toMatchObject([{ id: 'nested-1' }])
    expect(f.msg.getMultiMsg).toHaveBeenNthCalledWith(2, expect.anything(), 'merged-1', 'nested-1')
    expect(f.msg.getMultiMsg).toHaveBeenNthCalledWith(3, expect.anything(), 'nested-1', 'nested-1')
  })

  it('orders merged-forward entries by native sequence instead of the caller id order', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getDialogs()
    const conversation = bridge.getConversation('uid-1715311957')
    const now = Math.floor(Date.now() / 1000)
    const card = {
      ...f.message, msgId: 'merged-order', msgTime: String(now), msgSeq: '463100',
      msgType: 11, subMsgType: 7, sendStatus: 2,
      elements: [{
        elementType: 10, elementId: 'merged-order-element',
        arkElement: { bytesData: JSON.stringify({
          app: 'com.tencent.multimsg', prompt: '群聊的聊天记录',
          meta: { detail: { news: [{ text: 'Alice: one' }] } },
        }) },
      }],
    }
    const placeholder = {
      ...card, msgType: 2, subMsgType: 0, sendStatus: 1,
      elements: [{ elementType: 1, elementId: 'merged-order-placeholder', textElement: { content: '[聊天记录]' } }],
    }
    const accepted = { ...placeholder, sendStatus: 2 }
    f.msg.getLatestDbMsgs
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [placeholder, f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [accepted, f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [card, f.message] })
    f.msg.getMsgsByMsgId.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [
        { ...f.message, msgId: 'm3', msgSeq: '300', sendNickName: 'Carol' },
        { ...f.message, msgId: 'm1', msgSeq: '100', sendNickName: 'Alice' },
        { ...f.message, msgId: 'm2', msgSeq: '200', sendNickName: 'Bob' },
      ],
    })
    f.msg.multiForwardMsgWithComment.mockImplementationOnce(async () => {
      f.emitSent(placeholder)
      queueMicrotask(() => f.emitMessages([card]))
      return { result: 0, errMsg: '' }
    })

    // 客户端看到的顺序是 m3 / m1 / m2，QQ 的发送顺序是 m1 / m2 / m3。
    await expect(bridge.forwardMessages(conversation, ['m3', 'm1', 'm2'], conversation, true))
      .resolves.toMatchObject([{ id: 'merged-order' }])

    expect(mergedForwardEntries(f)).toMatchObject([
      { msgId: 'm1', senderShowName: 'Alice' },
      { msgId: 'm2', senderShowName: 'Bob' },
      { msgId: 'm3', senderShowName: 'Carol' },
    ])
  })

  it('keeps an entry without a native sequence at its caller position', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getDialogs()
    const conversation = bridge.getConversation('uid-1715311957')
    const now = Math.floor(Date.now() / 1000)
    const card = {
      ...f.message, msgId: 'merged-missing', msgTime: String(now), msgSeq: '463101',
      msgType: 11, subMsgType: 7, sendStatus: 2,
      elements: [{
        elementType: 10, elementId: 'merged-missing-element',
        arkElement: { bytesData: JSON.stringify({
          app: 'com.tencent.multimsg', prompt: '群聊的聊天记录',
          meta: { detail: { news: [{ text: 'Alice: one' }] } },
        }) },
      }],
    }
    const placeholder = {
      ...card, msgType: 2, subMsgType: 0, sendStatus: 1,
      elements: [{ elementType: 1, elementId: 'merged-missing-placeholder', textElement: { content: '[聊天记录]' } }],
    }
    const accepted = { ...placeholder, sendStatus: 2 }
    f.msg.getLatestDbMsgs
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [placeholder, f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [accepted, f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [card, f.message] })
    f.msg.getMsgsByMsgId.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [
        { ...f.message, msgId: 'm3', msgSeq: '300', sendNickName: 'Carol' },
        { ...f.message, msgId: 'm1', msgSeq: '100', sendNickName: 'Alice' },
      ],
    })
    f.msg.multiForwardMsgWithComment.mockImplementationOnce(async () => {
      f.emitSent(placeholder)
      queueMicrotask(() => f.emitMessages([card]))
      return { result: 0, errMsg: '' }
    })

    // 拿不到 msgSeq 的条目留在调用方给的位置，其余条目按 seq 填前面那些槽。
    await expect(bridge.forwardMessages(conversation, ['m3', 'gone', 'm1'], conversation, true))
      .resolves.toMatchObject([{ id: 'merged-missing' }])

    expect(mergedForwardEntries(f)).toMatchObject([
      { msgId: 'm1' },
      { msgId: 'gone' },
      { msgId: 'm3' },
    ])
  })

  it('prefers detailed XML merged-forward summaries over the generic message count', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getDialogs()
    const forwarded = {
      ...f.message, msgId: 'xml-forward',
      elements: [{
        elementType: 16, elementId: 'xml-forward-element',
        multiForwardMsgElement: {
          fileName: 'QQ用户的聊天记录', resId: 'xml-forward-resource',
          xmlContent: '<msg><item>'
            + '<title><![CDATA[QQ用户的聊天记录]]></title>'
            + '<summary><![CDATA[查看7条转发消息]]></summary>'
            + '<summary><![CDATA[Alice: 第一条<br/>Bob: 第二条 &amp; 回复]]></summary>'
            + '<summary>Carol: 第三条</summary>'
            + '</item></msg>',
        },
      }],
    }
    f.msg.getMultiMsg.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [forwarded] })

    await expect(bridge.getMultiForwardMessages({
      conversationId: 'uid-1715311957', rootMessageId: 'xml-forward',
    })).resolves.toMatchObject([{
      id: 'xml-forward', parts: [{
        type: 'multi-forward', title: 'QQ用户的聊天记录',
        preview: 'Alice: 第一条\nBob: 第二条 & 回复\nCarol: 第三条',
      }],
    }])
  })

  it('reads merged-forward previews from the card rows and never reports the QQ footer', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getDialogs()
    const card = (msgId: string, xmlContent: string) => ({
      ...f.message, msgId,
      elements: [{
        elementType: 16, elementId: `${msgId}-element`,
        multiForwardMsgElement: { fileName: '群聊的聊天记录', resId: `${msgId}-resource`, xmlContent },
      }],
    })
    // The layout QQ sends: a size-34 header, size-26 content rows and a
    // footer summary that only counts the records.
    const rows = card('rows', '<?xml version="1.0" encoding="utf-8"?>'
      + '<msg brief="[聊天记录]" m_fileName="rows" action="viewMultiMsg" tSum="2" flag="3" m_resid="rows" serviceID="35">'
      + '<item layout="1"><title color="#000000" size="34">群聊的聊天记录</title>'
      + '<title color="#777777" size="26">SaDOS: 解剖结论</title>'
      + '<title color="#777777" size="26">Bob: [图片]</title>'
      + '<hr></hr><summary color="#808080" size="26">查看2条转发消息</summary></item>'
      + '<source name="聊天记录"></source></msg>')
    const footerOnly = card('footer', '<msg><item layout="1">'
      + '<title color="#000000" size="34">群聊的聊天记录</title>'
      + '<summary color="#808080">查看 1 条转发消息</summary></item></msg>')
    f.msg.getMultiMsg.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [rows, footerOnly] })

    const messages = await bridge.getMultiForwardMessages({
      conversationId: 'uid-1715311957', rootMessageId: 'outer',
    })
    expect(messages.map((message) => message.parts[0])).toMatchObject([
      { type: 'multi-forward', title: '群聊的聊天记录', preview: 'SaDOS: 解剖结论\nBob: [图片]' },
      { type: 'multi-forward', title: '群聊的聊天记录' },
    ])
    // A card whose only text is the footer carries no preview: the relay
    // builds one from the archived records instead.
    const footerPart = messages[1].parts[0] as { preview?: string }
    expect(footerPart.preview).toBeUndefined()
    expect(JSON.stringify(messages)).not.toMatch(/查看\s*\d+\s*条转发消息/)
  })

  it('recognizes every QQ merged-forward placeholder as content-free', () => {
    for (const value of [
      '查看1条转发消息', '查看 12 条转发消息', '点击查看转发消息', '查看转发消息',
      '6条消息的合并转发', '共3条消息的合并转发', '[聊天记录]', '聊天记录', '合并转发',
    ]) {
      expect(isGenericMultiForwardSummary(value), value).toBe(true)
    }
    for (const value of ['Alice: 查看1条转发消息吗？', 'Bob: [图片]', '查看群聊的聊天记录']) {
      expect(isGenericMultiForwardSummary(value), value).toBe(false)
    }
  })

  it('defers merged-forward voice conversion until the media is opened', async () => {
    const f = fixture()
    const root = await mkdtemp(join(tmpdir(), 'qqnt-merged-voice-'))
    tempPaths.push(root)
    const wav = join(root, 'voice.wav')
    const silk = join(root, 'voice.silk')
    await execFileAsync('ffmpeg', [
      '-nostdin', '-y', '-v', 'error', '-f', 'lavfi', '-i',
      'anullsrc=r=24000:cl=mono', '-t', '0.04', wav,
    ])
    await encodePtt(wav, silk)
    const sourceSize = (await readFile(silk)).length
    const forwarded = {
      ...f.message,
      msgId: 'merged-voice',
      elements: [{ elementType: 4, elementId: 'voice', pttElement: {
        duration: 1, fileName: 'voice.silk', filePath: silk, fileSize: String(sourceSize),
      } }],
    }
    f.msg.getMultiMsg.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [forwarded] })
    const cacheRoot = join(root, 'cache-root')
    const bridge = new QQKernelBridge({ tempPath: cacheRoot })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: root })
    await bridge.getDialogs()

    const [message] = await bridge.getMultiForwardMessages({
      conversationId: 'uid-1715311957', rootMessageId: 'merged-root',
    })
    const part = message!.parts[0]
    if (!part || part.type !== 'media') throw new Error('expected deferred merged-forward voice media')
    expect(part.media).toMatchObject({
      voice: true, name: 'voice.ogg', mimeType: 'audio/ogg', duration: 1,
      locator: {
        kind: 'voice', sourcePath: silk, sourceSize,
      },
    })
    expect(part.media.size).toBeUndefined()
    expect(part.media.locator.filePath).toBeUndefined()
    await expect(readdir(join(cacheRoot, 'voice-cache'))).resolves.toEqual([])

    const opened = await bridge.openMedia(part.media.locator)
    expect(opened).toMatchObject({ mimeType: 'audio/ogg', offset: 0 })
    expect(opened!.size).toBeGreaterThan(0)
    expect(await readStream(opened!.stream)).toHaveLength(opened!.size)
    await expect(readdir(join(cacheRoot, 'voice-cache'))).resolves.toHaveLength(1)
  })

  it('creates transcript-scoped virtual participants from forwarded names and avatars', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getDialogs()
    const forwarded = [
      {
        ...f.message, msgId: 'forward-alice-1', senderUid: 'placeholder', senderUin: '1094950020',
        sendType: 1, sendNickName: 'Alice', sendMemberName: '', avatarMeta: 'avatar-a',
      },
      {
        ...f.message, msgId: 'forward-alice-2', senderUid: 'placeholder', senderUin: '1094950020',
        sendType: 0, sendNickName: ' Alice ', sendMemberName: '', avatarMeta: 'avatar-a',
      },
      {
        ...f.message, msgId: 'forward-bob', senderUid: 'placeholder', senderUin: '1094950020',
        sendType: 0, sendNickName: 'Bob', sendMemberName: '', avatarMeta: 'avatar-b',
      },
      {
        ...f.message, msgId: 'forward-other-alice', senderUid: 'placeholder', senderUin: '1094950020',
        sendType: 0, sendNickName: 'Alice', sendMemberName: '', avatarMeta: 'avatar-b',
      },
    ] satisfies MsgRecord[]
    f.msg.getMultiMsg.mockResolvedValue({ result: 0, errMsg: '', msgList: forwarded })
    const locator = { conversationId: 'uid-1715311957', rootMessageId: 'merged-virtual' }

    const first = await bridge.getMultiForwardMessages(locator)
    const repeated = await bridge.getMultiForwardMessages(locator)
    const otherTranscript = await bridge.getMultiForwardMessages({
      ...locator, rootMessageId: 'merged-other',
    })

    expect(first.map((message) => message.senderId)).toEqual([
      first[0]!.senderId,
      first[0]!.senderId,
      first[2]!.senderId,
      first[3]!.senderId,
    ])
    expect(new Set(first.map((message) => message.senderId)).size).toBe(3)
    expect(first[0]!.senderId).toMatch(/^qqnt-multi-forward-participant:[0-9a-f]{32}$/)
    expect(first.map((message) => message.outgoing)).toEqual([false, false, false, false])
    expect(first.map((message) => message.sender?.numericId)).toEqual([
      undefined, undefined, undefined, undefined,
    ])
    expect(repeated.map((message) => message.senderId)).toEqual(first.map((message) => message.senderId))
    expect(otherTranscript.map((message) => message.senderId)).not.toEqual(first.map((message) => message.senderId))
    // Without an archived face URL the placeholder account is all QQ offers,
    // so the qlogo avatar stays the fallback.
    expect(first[0]!.sender?.avatar).toMatchObject({
      id: 'avatar:user:' + first[0]!.senderId,
      locator: { avatarUin: '1094950020' },
    })
  })

  it('prefers the avatar QQ archived beside each merged-forward record', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getDialogs()
    const forwarded = [
      {
        ...f.message, msgId: 'archived-alice-1', senderUid: 'placeholder', senderUin: '1094950020',
        sendType: 0, sendNickName: 'Alice', sendMemberName: '', avatarMeta: 'avatar-a',
        multiTransInfo: { status: 1, msgId: 1, friendFlag: 1, fromAnonId: 'anon-alice', fromFaceUrl: 'https://thirdqq.qlogo.cn/avatar/alice/100' },
      },
      {
        ...f.message, msgId: 'archived-alice-2', senderUid: 'placeholder', senderUin: '1094950020',
        sendType: 0, sendNickName: 'Alice', sendMemberName: '', avatarMeta: 'avatar-a',
        multiTransInfo: { fromFaceUrl: 'https://thirdqq.qlogo.cn/avatar/alice/100' },
      },
      {
        ...f.message, msgId: 'archived-namesake', senderUid: 'placeholder', senderUin: '1094950020',
        sendType: 0, sendNickName: 'Alice', sendMemberName: '', avatarMeta: 'avatar-a',
        multiTransInfo: { fromFaceUrl: 'https://thirdqq.qlogo.cn/avatar/other-alice/100' },
      },
      {
        ...f.message, msgId: 'archived-bob', senderUid: 'placeholder', senderUin: '1094950020',
        sendType: 0, sendNickName: 'Bob', sendMemberName: '', avatarMeta: 'avatar-b',
        multiTransInfo: { fromFaceUrl: 'not-a-url' },
      },
    ] satisfies MsgRecord[]
    f.msg.getMultiMsg.mockResolvedValue({ result: 0, errMsg: '', msgList: forwarded })
    const locator = { conversationId: 'uid-1715311957', rootMessageId: 'merged-archived' }

    const messages = await bridge.getMultiForwardMessages(locator)

    // Records that share the archived avatar stay one participant; the same
    // name with another archived avatar is another author.
    expect(messages[0]!.senderId).toBe(messages[1]!.senderId)
    expect(messages[2]!.senderId).not.toBe(messages[0]!.senderId)
    expect(messages[0]!.sender?.avatar).toMatchObject({
      kind: 'image',
      locator: { avatarUrl: 'https://thirdqq.qlogo.cn/avatar/alice/100' },
    })
    expect(messages[2]!.sender?.avatar).toMatchObject({
      locator: { avatarUrl: 'https://thirdqq.qlogo.cn/avatar/other-alice/100' },
    })
    // An unusable archived URL falls back to the placeholder account avatar.
    expect(messages[3]!.sender?.avatar).toMatchObject({ locator: { avatarUin: '1094950020' } })
  })

  it('uses include-self for current QQ direct-chat history', async () => {
    const f = fixture()
    f.msg.getMsgsIncludeSelf = vi.fn(async () => ({
      result: 0, errMsg: '', msgList: [f.message],
    }))
    f.msg.getAioFirstViewLatestMsgs = vi.fn(async () => ({
      result: 0, errMsg: '', msgList: [f.message], needContinueGetMsg: false,
    }))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const [conversation] = (await bridge.getDialogs()).conversations

    await expect(bridge.getHistory(conversation)).resolves.toMatchObject({
      messages: [{ id: 'm1' }],
    })
    expect(f.msg.getMsgsIncludeSelf).toHaveBeenCalledOnce()
    expect(f.msg.getAioFirstViewLatestMsgs).not.toHaveBeenCalled()
    expect(f.msg.getLatestDbMsgs).not.toHaveBeenCalled()
  })

  it('races QQ group first-view cache with include-self instead of waiting on a stuck cache call', async () => {
    const f = fixture()
    f.msg.getAioFirstViewLatestMsgs = vi.fn(() => new Promise<never>(() => {}))
    f.msg.getMsgsIncludeSelf = vi.fn(async () => ({
      result: 0, errMsg: '', msgList: [{ ...f.message, chatType: 2, peerUid: '565265554', peerUin: '565265554' }],
    }))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getHistory(bridge.getConversation('565265554'))).resolves.toMatchObject({
      messages: [{ id: 'm1', conversationId: '565265554' }],
    })
    expect(f.msg.getAioFirstViewLatestMsgs).toHaveBeenCalledOnce()
    expect(f.msg.getMsgsIncludeSelf).toHaveBeenCalledOnce()
  })

  it('serves the final page when QQ reports kNoMoreMsg instead of failing the request', async () => {
    const f = fixture()
    // QQ 在历史边界上返回 kNoMoreMsg (2004000) 并附上最后一页真实消息；
    // 官方客户端照常消费这一页，bridge 也不能把它变成 500。
    f.msg.getMsgsIncludeSelf = vi.fn(async () => ({
      result: 2_004_000, errMsg: 'no any more msg!', msgList: [f.message],
    }))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const [conversation] = (await bridge.getDialogs()).conversations

    await expect(bridge.getHistory(conversation, { beforeId: 'm2', limit: 1 })).resolves.toMatchObject({
      messages: [{ id: 'm1' }],
    })
    // 已经到底了，不能再用游标让调用方继续往前翻。
    expect((await bridge.getHistory(conversation, { beforeId: 'm2', limit: 1 })).nextCursor)
      .toBeUndefined()
  })

  it('still fails an anchored page on a genuine QQ error', async () => {
    const f = fixture()
    f.msg.getMsgsIncludeSelf = vi.fn(async () => ({
      result: 5, errMsg: 'native failure', msgList: [],
    }))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const [conversation] = (await bridge.getDialogs()).conversations

    await expect(bridge.getHistory(conversation, { beforeId: 'm2', limit: 50 }))
      .rejects.toThrow('getMsgs: native failure (5)')
  })

  it('streams request bytes into QQ staging without collecting a body Buffer', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const chunks = [Buffer.alloc(64 * 1024, 0x61), Buffer.alloc(64 * 1024, 0x62)]
    await bridge.send({
      conversationId: 'uid-1715311957',
      media: [{ kind: 'file', name: 'stream.bin', size: chunks.reduce((sum, chunk) => sum + chunk.length, 0) }],
    }, Readable.from(chunks))
    expect(f.sentBodies).toEqual([Buffer.concat(chunks)])
  })

  it('sends images with real source metadata and rejects kSendFailed', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    f.protocolSend.mockImplementation(async () => {
      setTimeout(() => f.emitMessages([{ ...f.message, sendStatus: 0 }]), 5)
      return { sequence: 1n, clientSequence: 2n, sendTime: 3 }
    })

    await expect(bridge.send({
      conversationId: 'uid-1715311957',
      media: [{ kind: 'image', name: 'tiny.png', size: png.length }],
    }, Readable.from([png]))).rejects.toThrow('QQ send failed')
    expect(f.imageUpload).toHaveBeenCalledWith(
      1, 'uid-1715311957', '10000', expect.objectContaining({
        name: 'tiny.png', size: png.length, width: 1, height: 1,
        md5: 'e44e7ecfec99356632c13cd3eaa3e250',
      }), expect.anything(),
    )
  })

  it('uses declared JPEG dimensions and type for the native image element', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    await bridge.send({
      conversationId: 'uid-1715311957',
      media: [{ kind: 'image', name: 'wide.jpeg', size: jpeg.length, width: 1096, height: 892 }],
    }, Readable.from([jpeg]))

    expect(f.imageUpload).toHaveBeenCalledWith(
      1, 'uid-1715311957', '10000', expect.objectContaining({
        name: 'wide.jpeg', width: 1096, height: 892, picType: 1000,
      }), expect.anything(),
    )
  })

  it('streams multiple framed images into one native message without joining their buffers', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const first = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const second = Buffer.from(first)
    second[second.length - 1] ^= 1
    const frame = (bytes: Buffer) => [
      Buffer.from([0, 0, 0, bytes.length]), bytes, Buffer.alloc(4),
    ]
    const sent = await bridge.send({
      conversationId: 'uid-1715311957', mediaFraming: 'length-prefixed-v1',
      media: [
        { kind: 'image', name: 'first.png', size: first.length },
        { kind: 'image', name: 'second.png', size: second.length },
      ],
    }, Readable.from([...frame(first), ...frame(second)]))

    expect(f.imageUpload).toHaveBeenNthCalledWith(
      1, 1, 'uid-1715311957', '10000',
      expect.objectContaining({ name: 'first.png', md5: 'e44e7ecfec99356632c13cd3eaa3e250' }),
      expect.anything(),
    )
    expect(f.imageUpload).toHaveBeenNthCalledWith(
      2, 1, 'uid-1715311957', '10000',
      expect.objectContaining({ name: 'second.png', md5: '5b118909b999cf913eb2ab9e8972fbe0' }),
      expect.anything(),
    )
    expect(f.protocolSend.mock.calls.at(-1)?.[3]).toHaveLength(2)
    expect(sent.parts.filter((part) => part.type === 'media')).toHaveLength(2)
  })

  it('keeps the caller element order for an interleaved text and image body', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const frame = (bytes: Buffer) => [
      Buffer.from([0, 0, 0, bytes.length]), bytes, Buffer.alloc(4),
    ]
    await bridge.send({
      conversationId: 'uid-1715311957',
      mediaFraming: 'length-prefixed-v1',
      parts: [
        { type: 'text', text: 'leading' },
        { type: 'media', media: { kind: 'image', name: 'first.png', size: png.length } },
        { type: 'text', text: 'closing' },
        { type: 'media', media: { kind: 'image', name: 'second.png', size: png.length } },
      ],
    }, Readable.from([...frame(png), ...frame(png)]))

    const parts = f.protocolSend.mock.calls.at(-1)?.[3] ?? []
    expect(parts.map((part) => part.kind)).toEqual(['text', 'image', 'text', 'image'])
    expect(parts[0]).toMatchObject({ kind: 'text', text: 'leading' })
    expect(parts[2]).toMatchObject({ kind: 'text', text: 'closing' })
  })

  it('rejects an ordered body whose prepared media does not cover every item', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.send({
      conversationId: 'uid-1715311957',
      parts: [
        {
          type: 'media', media: { kind: 'image', name: 'first.png', size: 4 },
          prepared: { kind: 'image', fileUuid: 'first', msgInfo: 'msg-info' },
        },
        { type: 'media', media: { kind: 'image', name: 'second.png', size: 4 } },
      ],
    }, Readable.from([]))).rejects.toThrow('prepared media parts must cover every media item')
  })

  it('sends an ordered body whose media is already prepared for CDN reuse', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const image = (name: string, fileUuid: string) => ({
      type: 'media' as const,
      media: {
        kind: 'image' as const, name, size: 4, mimeType: 'image/png',
        md5: 'a'.repeat(32), sha1: 'b'.repeat(40),
      },
      prepared: { kind: 'image' as const, fileUuid, msgInfo: 'bXNnLWluZm8' },
    })

    // The shape a relay sends: every media item already uploaded to QQ's CDN.
    const message = await bridge.send({
      conversationId: 'uid-1715311957',
      parts: [
        { type: 'text', text: 'leading' },
        image('first.png', 'first-uuid'),
        { type: 'text', text: 'closing' },
        image('second.png', 'second-uuid'),
      ],
    }, Readable.from([]))

    const parts = f.protocolSend.mock.calls.at(-1)?.[3] ?? []
    expect(parts.map((part) => part.kind)).toEqual(['text', 'image', 'text', 'image'])
    expect(parts[1]).toMatchObject({ kind: 'image', upload: { fileUuid: 'first-uuid' } })
    expect(parts[3]).toMatchObject({ kind: 'image', upload: { fileUuid: 'second-uuid' } })
    expect(message.id).toBeTruthy()
  })

  it('publishes a hashed group file through CDN upload and OidbSvcTrpcTcp.0x6d9_4', async () => {
    const f = fixture()
    const file = Buffer.from([4, 5, 6, 7])
    const received: Buffer[] = []
    const fileUpload = vi.spyOn(QQPacketClient.prototype, 'uploadFile')
      .mockImplementation(async (_chat, _peer, _uin, _uid, _spec, source) => {
        for await (const chunk of source) received.push(Buffer.from(chunk))
        return { fileUuid: 'direct.bin', exists: true, commandId: 71 }
      })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await bridge.send({
      conversationId: '1058754719',
      media: [{
        kind: 'file', name: 'direct.bin', size: file.length,
        md5: 'a6b8537b97d58b417d3dfdd1030b15d2', sha1: '13a936c521299ecb9702d0b63e6458171f926bba',
        file10MMd5: 'a6b8537b97d58b417d3dfdd1030b15d2',
      }],
    }, Readable.from([file]))

    expect(Buffer.concat(received)).toEqual(file)
    expect(fileUpload).toHaveBeenCalledOnce()
    expect(f.groupFilePublish).toHaveBeenCalledWith('1058754719', 'direct.bin')
    expect(f.protocolSend).not.toHaveBeenCalled()
    expect(f.msg.sendMsg).not.toHaveBeenCalled()
    expect(f.sentBodies).toEqual([])
  })

  it('confirms a group file send that QQ renamed, matching the published file UUID', async () => {
    const f = fixture()
    const file = Buffer.from([4, 5, 6, 7])
    const publisher = vi.spyOn(QQPacketClient.prototype, 'publishGroupFile')
      .mockImplementation(async (peerUin, fileUuid) => {
        // 群里已有同名文件时 QQ 会把落地的名字改成 `名字.1`，回包消息只能靠 UUID 认人。
        queueMicrotask(() => f.emitReceived([{
          ...f.message,
          msgId: 'm-renamed-file', msgSeq: '13056', chatType: 2,
          peerUid: peerUin, peerUin, sendStatus: 2, elements: [{
            elementType: 3, elementId: 'file-element', fileElement: {
              fileName: 'direct.bin.1', fileSize: '4', filePath: '', fileUuid, fileSubId: '',
              fileMd5: '', fileSha: '', fileSha3: '', file10MMd5: '',
            },
          }],
        }]))
        return { published: true }
      })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const sent = await bridge.send({
      conversationId: '1058754719',
      media: [{
        kind: 'file', name: 'direct.bin', size: file.length,
        md5: 'a6b8537b97d58b417d3dfdd1030b15d2', sha1: '13a936c521299ecb9702d0b63e6458171f926bba',
        file10MMd5: 'a6b8537b97d58b417d3dfdd1030b15d2',
      }],
    }, Readable.from([file]))

    expect(publisher).toHaveBeenCalledWith('1058754719', 'direct.bin')
    expect(sent.id).toBe('m-renamed-file')
    // 发送方看到的仍然是自己选的文件名，而不是 QQ 落库的 `direct.bin.1`。
    expect(sent.parts).toMatchObject([{
      type: 'media',
      media: { kind: 'file', name: 'direct.bin', locator: { fileName: 'direct.bin' } },
    }])
  })

  it('confirms a group file send whose echo only carries the QQ-renamed name', async () => {
    const f = fixture()
    const file = Buffer.from([4, 5, 6, 7])
    vi.spyOn(QQPacketClient.prototype, 'publishGroupFile')
      .mockImplementation(async (peerUin, fileUuid) => {
        // 老版本回包只给出落库后的名字（`.1`），没有可用的 UUID。
        queueMicrotask(() => f.emitReceived([{
          ...f.message,
          msgId: 'm-renamed-only', msgSeq: '13057', chatType: 2,
          peerUid: peerUin, peerUin, sendStatus: 2, elements: [{
            elementType: 3, elementId: 'file-element', fileElement: {
              fileName: 'direct.bin.1', fileSize: '4', filePath: '', fileUuid: `${fileUuid}-other`,
              fileSubId: '', fileMd5: '', fileSha: '', fileSha3: '', file10MMd5: '',
            },
          }],
        }]))
        return { published: true }
      })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const sent = await bridge.send({
      conversationId: '1058754719',
      media: [{
        kind: 'file', name: 'direct.bin', size: file.length,
        md5: 'a6b8537b97d58b417d3dfdd1030b15d2', sha1: '13a936c521299ecb9702d0b63e6458171f926bba',
        file10MMd5: 'a6b8537b97d58b417d3dfdd1030b15d2',
      }],
    }, Readable.from([file]))

    expect(sent.id).toBe('m-renamed-only')
  })

  it('does not confirm a group file send when the echo is an unrelated file', async () => {
    const f = fixture()
    const file = Buffer.from([4, 5, 6, 7])
    vi.spyOn(QQPacketClient.prototype, 'publishGroupFile')
      .mockImplementation(async (peerUin, fileUuid) => {
        queueMicrotask(() => f.emitReceived([{
          ...f.message,
          msgId: 'm-other-file', msgSeq: '13058', chatType: 2,
          peerUid: peerUin, peerUin, sendStatus: 2, elements: [{
            elementType: 3, elementId: 'file-element', fileElement: {
              fileName: 'other.bin', fileSize: '4', filePath: '', fileUuid: `${fileUuid}-other`,
              fileSubId: '', fileMd5: '', fileSha: '', fileSha3: '', file10MMd5: '',
            },
          }],
        }]))
        return { published: true }
      })
    const bridge = new QQKernelBridge({ sendTimeoutMs: 150 })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.send({
      conversationId: '1058754719',
      media: [{
        kind: 'file', name: 'direct.bin', size: file.length,
        md5: 'a6b8537b97d58b417d3dfdd1030b15d2', sha1: '13a936c521299ecb9702d0b63e6458171f926bba',
        file10MMd5: 'a6b8537b97d58b417d3dfdd1030b15d2',
      }],
    }, Readable.from([file]))).rejects.toThrow('QQ did not confirm message 0')
  })

  it('rejects group file captions before uploading to QQ CDN', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.send({
      conversationId: '1058754719', text: 'caption',
      media: [{ kind: 'file', name: 'direct.bin', size: 4 }],
    }, Readable.from([Buffer.from('file')]))).rejects.toThrow('exactly one file without a caption')
    expect(f.fileUpload).not.toHaveBeenCalled()
    expect(f.groupFilePublish).not.toHaveBeenCalled()
  })

  it('returns a direct Highway plan and sends its uploaded image metadata with an empty body', async () => {
    const f = fixture()
    const prepare = vi.spyOn(QQPacketClient.prototype, 'prepareImageUpload').mockResolvedValue({
      upload: {
        fileUuid: 'prepared-image', ipv4s: [{ host: '127.0.0.1', port: 8080 }],
        msgInfo: Buffer.from('prepared-msg-info'), msgInfoBodies: [Buffer.from('body')],
        compatQMsg: Buffer.from('compat'), ukey: 'ukey',
      },
      highway: {
        session: { ticket: Buffer.from('ticket'), servers: [{ host: '127.0.0.1', port: 8080 }] },
        extendInfo: Buffer.from('extend'), commandId: 1003, sequenceStart: 41,
      },
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const media = {
      kind: 'image' as const, name: 'direct.png', size: 3,
      md5: '5289df737df57326fcdd22597afb1fac', sha1: '7037807198c22a7d2b0807371d763779a84fdfcf',
      width: 1, height: 1,
    }

    const plan = await bridge.prepareMediaUpload('uid-1715311957', media)
    expect(plan).toEqual({
      prepared: {
        kind: 'image', fileUuid: 'prepared-image',
        msgInfo: Buffer.from('prepared-msg-info').toString('base64url'),
        compatQMsg: Buffer.from('compat').toString('base64url'),
      },
      highway: {
        servers: [{ host: '127.0.0.1', port: 8080 }],
        ticket: Buffer.from('ticket').toString('base64url'),
        extendInfo: Buffer.from('extend').toString('base64url'),
        selfUin: '10000', commandId: 1003, sequenceStart: 41,
        blockSize: HIGHWAY_BLOCK_SIZE, fileSize: 3,
        fileMd5: '5289df737df57326fcdd22597afb1fac',
      },
    })
    const sent = await bridge.send({
      conversationId: 'uid-1715311957', media: [media], uploadedMedia: [plan.prepared],
    }, Readable.from([]))

    expect(sent).toMatchObject({ id: 'm1', parts: [{ type: 'media', media: { kind: 'image' } }] })
    expect(prepare).toHaveBeenCalledWith(1, 'uid-1715311957', expect.objectContaining({
      name: 'direct.png', size: 3, picType: 1001,
    }))
    expect(f.imageUpload).not.toHaveBeenCalled()
    expect(f.protocolSend).toHaveBeenCalledWith(
      1, 'uid-1715311957', '1715311957', [expect.objectContaining({
        kind: 'image', upload: expect.objectContaining({
          fileUuid: 'prepared-image', msgInfo: Buffer.from('prepared-msg-info'),
        }),
      })], 'self',
    )
    expect(f.msg.sendMsg).not.toHaveBeenCalled()
  })

  it('returns dual Highway video plans and sends the prepared video through PbSendMsg', async () => {
    const f = fixture()
    const thumbnail = {
      size: 321, md5: '00112233445566778899aabbccddeeff',
      sha1: '00112233445566778899aabbccddeeff00112233', width: 320, height: 180,
    }
    const prepare = vi.spyOn(QQPacketClient.prototype, 'prepareVideoUpload').mockResolvedValue({
      upload: {
        fileUuid: 'prepared-video', thumbnailFileUuid: 'prepared-thumbnail',
        msgInfo: Buffer.from('prepared-video-msg-info'), msgInfoBodies: [Buffer.from('video'), Buffer.from('thumb')],
        videoUkey: 'video-ukey', videoIpv4s: [{ host: '127.0.0.1', port: 8080 }],
        thumbnailUkey: 'thumb-ukey', thumbnailIpv4s: [{ host: '127.0.0.1', port: 8080 }],
      },
      thumbnail,
      highway: {
        session: { ticket: Buffer.from('ticket'), servers: [{ host: '127.0.0.1', port: 8080 }] },
        extendInfo: Buffer.from('video-extend'), commandId: 1001, sequenceStart: 41,
      },
      thumbnailHighway: {
        session: { ticket: Buffer.from('ticket'), servers: [{ host: '127.0.0.1', port: 8080 }] },
        extendInfo: Buffer.from('thumb-extend'), commandId: 1002, sequenceStart: 42,
      },
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const media = {
      kind: 'video' as const, name: 'clip.mp4', mimeType: 'video/mp4', size: 3,
      md5: '5289df737df57326fcdd22597afb1fac', sha1: '7037807198c22a7d2b0807371d763779a84fdfcf',
      width: 320, height: 180, duration: 2, thumbnail,
    }

    const plan = await bridge.prepareMediaUpload('uid-1715311957', media)
    expect(plan).toEqual({
      prepared: {
        kind: 'video', fileUuid: 'prepared-video',
        msgInfo: Buffer.from('prepared-video-msg-info').toString('base64url'),
      },
      highway: {
        servers: [{ host: '127.0.0.1', port: 8080 }],
        ticket: Buffer.from('ticket').toString('base64url'),
        extendInfo: Buffer.from('video-extend').toString('base64url'),
        selfUin: '10000', commandId: 1001, sequenceStart: 41,
        blockSize: HIGHWAY_BLOCK_SIZE, fileSize: 3,
        fileMd5: '5289df737df57326fcdd22597afb1fac',
      },
      auxiliaryHighways: [{
        role: 'thumbnail',
        highway: {
          servers: [{ host: '127.0.0.1', port: 8080 }],
          ticket: Buffer.from('ticket').toString('base64url'),
          extendInfo: Buffer.from('thumb-extend').toString('base64url'),
          selfUin: '10000', commandId: 1002, sequenceStart: 42,
          blockSize: HIGHWAY_BLOCK_SIZE, fileSize: thumbnail.size,
          fileMd5: thumbnail.md5,
        },
      }],
    })
    const sent = await bridge.send({
      conversationId: 'uid-1715311957', text: 'caption', media: [media], uploadedMedia: [plan.prepared],
    }, Readable.from([]))

    expect(sent).toMatchObject({ id: 'm1', parts: expect.any(Array) })
    expect(prepare).toHaveBeenCalledWith(1, 'uid-1715311957', expect.objectContaining({
      name: 'clip.mp4', mimeType: 'video/mp4', size: 3, width: 320, height: 180, duration: 2,
      thumbnail,
    }))
    expect(f.protocolSend).toHaveBeenCalledWith(
      1, 'uid-1715311957', '1715311957', [
        { kind: 'text', text: 'caption' },
        expect.objectContaining({
          kind: 'video', upload: expect.objectContaining({
            fileUuid: 'prepared-video', msgInfo: Buffer.from('prepared-video-msg-info'),
          }),
        }),
      ], 'self',
    )
    expect(f.fileUpload).not.toHaveBeenCalled()
    expect(f.groupFilePublish).not.toHaveBeenCalled()
    expect(f.msg.sendMsg).not.toHaveBeenCalled()
  })

  it('finalizes private preuploaded file metadata before PbSendMsg', async () => {
    const f = fixture()
    const complete = vi.spyOn(QQPacketClient.prototype, 'completeFileUpload')
      .mockImplementation(async (_chatType, _peerUid, _selfUid, upload) => {
        upload.privateMetadata = {
          field1: 1, field6: 6, field7: Buffer.from('seven'), field8: Buffer.from('eight'), timestamp1: 9,
        }
      })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const media = {
      kind: 'file' as const, name: 'direct.bin', size: 4,
      md5: 'a6b8537b97d58b417d3dfdd1030b15d2', sha1: '13a936c521299ecb9702d0b63e6458171f926bba',
      file10MMd5: 'a6b8537b97d58b417d3dfdd1030b15d2',
    }
    await bridge.send({
      conversationId: 'uid-1715311957', media: [media], uploadedMedia: [{
        kind: 'file', fileUuid: 'prepared-file', fileHash: 'file-hash', exists: false, commandId: 95,
      }],
    }, Readable.from([]))

    expect(complete).toHaveBeenCalledWith(1, 'uid-1715311957', 'self', expect.objectContaining({
      fileUuid: 'prepared-file', fileHash: 'file-hash', commandId: 95,
    }))
    expect(f.fileUpload).not.toHaveBeenCalled()
    expect(f.msg.sendMsg).not.toHaveBeenCalled()
  })

  it('lists, decrypts, sends, and maps QQ market stickers', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-market-sticker-'))
    tempPaths.push(directory)
    const detailPath = join(directory, 'pack.json')
    const staticPath = join(directory, 'sticker.png')
    const dynamicPath = join(directory, 'sticker.gif.encrypt')
    await writeFile(detailPath, JSON.stringify({
      name: 'Downloaded QQ Waves',
      isApng: 0,
      imgs: [{ id: 'emoji-a', wWidthInPhone: 320, wHeightInPhone: 180, isApng: 1 }],
    }))
    await writeFile(staticPath, Buffer.from('static'))
    const gif = Buffer.from('GIF89a-decrypted-sticker')
    await writeFile(dynamicPath, gif.map((byte, index) => index % 50 < 20 ? ~byte : byte))
    f.msg.fetchMarketEmoticonList.mockResolvedValue({
      result: 0, errMsg: '', marketEmoticonInfo: { roamEmojiTab: {
        timesTamp: 7, segmentFlag: -1,
        ordinaryTabinfoList: [{ epId: 42, wordingId: 9, tabType: 3, tabName: 'QQ Waves' }],
        magicTabinfoList: [], smallTabinfoList: [], epIds: [42],
      } },
    })
    f.msg.getMarketEmoticonPath.mockImplementation(async (epId, ids, serviceType) => {
      let pathMap = new Map<string, { isExist: boolean, path: string }>()
      if (serviceType === 1) pathMap = new Map([[String(epId), { isExist: true, path: detailPath }]])
      if (serviceType === 3) pathMap = new Map(ids.map((id: string) => [id, { isExist: true, path: staticPath }]))
      if (serviceType === 5) pathMap = new Map(ids.map((id: string) => [id, { isExist: true, path: dynamicPath }]))
      return { result: 0, errMsg: '', pathMap }
    })
    f.msg.getMarketEmoticonEncryptKeys.mockResolvedValue({
      result: 0, errMsg: '', encryptKeyMap: new Map([['emoji-a', 'secret']]),
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })

    await expect(bridge.getStickerPacks()).resolves.toMatchObject({
      packs: [
        { packId: 'qq-favorites', title: 'QQ 收藏表情', count: 0 },
        { packId: '42', title: 'QQ Waves' },
      ],
    })
    const pack = await bridge.getStickerPack('42')
    expect(pack).toMatchObject({
      packId: '42', count: 1,
      stickers: [{
        stickerId: 'market:42:emoji-a', format: 'animated', mimeType: 'image/gif',
        width: 320, height: 180, size: gif.length,
        reference: { staticSize: Buffer.from('static').length },
      }],
    })
    const opened = await bridge.openSticker(pack!.stickers[0].reference)
    expect(opened.mimeType).toBe('image/gif')
    expect(await readStream(opened.stream)).toEqual(gif)

    let favoritePath: string | undefined
    f.msg.addFavEmoji.mockImplementation(async (request) => {
      favoritePath = request.emojiPath
      expect(request).toMatchObject({
        emojiId: 'emoji-a', packageId: 42, isMarkFace: true, isOrigin: false,
      })
      expect(request.emojiPath).not.toBe(dynamicPath)
      expect(await readFile(request.emojiPath)).toEqual(gif)
      return { result: 0, errMsg: '', isExist: 0 }
    })
    await bridge.setSavedSticker(pack!.stickers[0].reference, true)
    expect(f.msg.fetchMarketEmoticonAuthDetail).toHaveBeenCalledWith({
      epId: 42, eId: 'emoji-a', scene: 0,
    })
    expect(favoritePath).toBeDefined()
    expect(existsSync(favoritePath!)).toBe(false)

    const record = {
      ...f.message,
      sendStatus: 2,
      elements: [{
        elementType: 11, elementId: 'market-element',
        marketFaceElement: {
          itemType: 6, faceInfo: 1, emojiPackageId: 42, subType: 3, mediaType: 0,
          imageWidth: 320, imageHeight: 180, faceName: '[Wave]', emojiId: 'emoji-a',
          // QQ's send confirmation can omit both animation hints even though
          // the submitted market face remains animated for other clients.
          key: '', staticFacePath: staticPath,
        },
      }],
    } satisfies MsgRecord
    f.protocolSend.mockImplementation(async () => {
      queueMicrotask(() => f.emitMessages([record]))
      return { sequence: 1n, clientSequence: 2n, sendTime: 3 }
    })
    const sent = await bridge.send({
      conversationId: 'uid-1715311957', sticker: pack!.stickers[0].reference,
    }, Readable.from([]))
    expect(f.protocolSend).toHaveBeenCalledWith(
      1, 'uid-1715311957', '1715311957', [{ kind: 'market-face', face: expect.objectContaining({
        packageId: 42, emojiId: 'emoji-a', key: 'secret',
      }) }], 'self',
    )
    expect(f.msg.sendMsg).not.toHaveBeenCalled()
    expect(sent.parts).toMatchObject([{ type: 'sticker', sticker: {
      stickerId: 'market:42:emoji-a', format: 'animated', mimeType: 'image/gif',
      reference: { animated: true, key: 'secret', dynamicPath },
    } }])

    await rm(dynamicPath)
    f.msg.fetchMarketEmoticonAioImage.mockImplementation(async () => {
      await writeFile(dynamicPath, gif.map((byte, index) => index % 50 < 20 ? ~byte : byte))
      return { result: 0, errMsg: '' }
    })
    expect(await readStream((await bridge.openSticker(pack!.stickers[0].reference)).stream)).toEqual(gif)
    expect(f.msg.fetchMarketEmoticonAioImage).toHaveBeenCalledWith(expect.objectContaining({ jobType: 0 }))

    // A received market sticker can belong to a pack that is not installed and
    // therefore absent from the bottom emoji catalog. Resolve it directly by
    // its opaque package ID through the current QQ API.
    f.msg.fetchMarketEmotionJsonFile = vi.fn(async () => ({ result: 0, errMsg: '' }))
    await expect(bridge.getStickerPack('43')).resolves.toMatchObject({
      packId: '43', title: 'Downloaded QQ Waves',
      stickers: [{ packId: '43', stickerId: 'market:43:emoji-a', title: 'Downloaded QQ Waves' }],
    })
    expect(f.msg.fetchMarketEmotionJsonFile).toHaveBeenCalledWith(43)
    await expect(bridge.getStickerPacks()).resolves.toMatchObject({
      packs: [
        { packId: 'qq-favorites' },
        { packId: '42', title: 'QQ Waves' },
        { packId: '43', title: 'Downloaded QQ Waves', count: 1 },
      ],
    })
  })

  it('serializes concurrent QQ market downloads and refreshes missing encryption keys', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-market-queue-'))
    tempPaths.push(directory)
    const gif = Buffer.from('GIF89a-queued-market-sticker')
    const encrypted = gif.map((byte, index) => index % 50 < 20 ? ~byte : byte)
    const paths = new Map([
      ['first', join(directory, 'first.gif.encrypt')],
      ['second', join(directory, 'second.gif.encrypt')],
    ])
    let active = 0
    let maxActive = 0
    f.msg.getMarketEmoticonPath.mockImplementation(async (_epId, ids, serviceType) => ({
      result: 0, errMsg: '',
      pathMap: new Map(ids.map((id: string) => [id, {
        isExist: serviceType === 5 && existsSync(paths.get(id)!),
        path: serviceType === 5 ? paths.get(id)! : '',
      }])),
    }))
    f.msg.getMarketEmoticonEncryptKeys = vi.fn(async (_epId: number, ids: string[]) => ({
      result: 0, errMsg: '', encryptKeyMap: new Map(ids.map((id) => [id, `key-${id}`])),
    }))
    f.msg.fetchMarketEmoticonAioImage = vi.fn(async (request: {
      epId: number
      eId: string
      name: string
      encryptKey: string
      width: number
      height: number
      jobType: number
    }) => {
      active++
      maxActive = Math.max(maxActive, active)
      try {
        expect(request.encryptKey).toBe(`key-${request.eId}`)
        await new Promise((resolve) => setTimeout(resolve, 10))
        await writeFile(paths.get(request.eId)!, encrypted)
        return { result: 0, errMsg: '' }
      } finally {
        active--
      }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
    const reference = (stickerId: string): QQStickerReference => ({
      kind: 'market', packageId: '42', stickerId, name: stickerId, key: '',
      width: 240, height: 240, animated: true, mimeType: 'image/gif',
    })

    const [first, second] = await Promise.all([
      bridge.openSticker(reference('first')),
      bridge.openSticker(reference('second')),
    ])

    expect(maxActive).toBe(1)
    expect(f.msg.fetchMarketEmoticonAioImage).toHaveBeenCalledTimes(2)
    expect(await readStream(first.stream)).toEqual(gif)
    expect(await readStream(second.stream)).toEqual(gif)
  })

  it('detects encrypted APNG market bytes for both pack and received-message sticker metadata', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-market-apng-'))
    tempPaths.push(directory)
    const detailPath = join(directory, 'pack.json')
    const staticPath = join(directory, 'sticker.png')
    const dynamicPath = join(directory, 'sticker.gif.encrypt')
    const apng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAYAAADN5B7xAAAACXBIWXMAAAABAAAAAQBPJcTWAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAAMAAAACAAAAAAAAAAAAAEACgAAGya3gAAAABRJREFUeJxj+MPA8J8UzDCqgRYaAJjXviFq8lROAAAAGmZjVEwAAAABAAAADAAAAAgAAAAAAAAAAAABAAoAAIBVXVQAAAAXZmRBVAAAAAJ4nGNgYPj7nzQ8qoEGGgAlJ76BvcErGQAAAABJRU5ErkJggg==',
      'base64',
    )
    await writeFile(detailPath, JSON.stringify({
      name: 'APNG Pack', isApng: 1,
      imgs: [{ id: 'apng-a', wWidthInPhone: 320, wHeightInPhone: 180, isApng: 1 }],
    }))
    await writeFile(staticPath, Buffer.from('static'))
    await writeFile(dynamicPath, apng.map((byte, index) => index % 50 < 20 ? ~byte : byte))
    f.msg.fetchMarketEmoticonList.mockResolvedValue({
      result: 0, errMsg: '', marketEmoticonInfo: { roamEmojiTab: {
        timesTamp: 7, segmentFlag: -1,
        ordinaryTabinfoList: [{ epId: 44, wordingId: 9, tabType: 3, tabName: 'APNG Pack' }],
        magicTabinfoList: [], smallTabinfoList: [], epIds: [44],
      } },
    })
    f.msg.getMarketEmoticonPath.mockImplementation(async (epId, ids, serviceType) => {
      let pathMap = new Map<string, { isExist: boolean, path: string }>()
      if (serviceType === 1) pathMap = new Map([[String(epId), { isExist: true, path: detailPath }]])
      if (serviceType === 3) pathMap = new Map(ids.map((id: string) => [id, { isExist: true, path: staticPath }]))
      if (serviceType === 5) pathMap = new Map(ids.map((id: string) => [id, { isExist: true, path: dynamicPath }]))
      return { result: 0, errMsg: '', pathMap }
    })
    f.msg.getMarketEmoticonEncryptKeys.mockResolvedValue({
      result: 0, errMsg: '', encryptKeyMap: new Map([['apng-a', 'secret']]),
    })
    f.message.elements = [{
      elementType: 11, elementId: 'market-apng', marketFaceElement: {
        itemType: 6, faceInfo: 1, emojiPackageId: 44, subType: 3, mediaType: 0,
        imageWidth: 320, imageHeight: 180, faceName: '[APNG]', emojiId: 'apng-a',
        emojiType: 2, key: 'secret', staticFacePath: staticPath, dynamicFacePath: dynamicPath,
      },
    }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })

    await bridge.getStickerPacks()
    const pack = await bridge.getStickerPack('44')
    expect(pack).toMatchObject({
      stickers: [{
        stickerId: 'market:44:apng-a', format: 'animated', mimeType: 'image/apng',
        reference: { mimeType: 'image/apng', dynamicPath },
      }],
    })
    const [message] = (await bridge.getHistory(bridge.getConversation('uid-1715311957'))).messages
    expect(message.parts).toMatchObject([{ type: 'sticker', sticker: {
      stickerId: 'market:44:apng-a', format: 'animated', mimeType: 'image/apng',
      reference: { mimeType: 'image/apng', dynamicPath },
    } }])
    const asset = await bridge.openSticker(pack!.stickers[0].reference)
    expect(asset.mimeType).toBe('image/apng')
    expect(await readStream(asset.stream)).toEqual(apng)

    // QQ's outgoing confirmation can omit APNG hints after the local dynamic
    // cache path has disappeared. Keep the MIME from the submitted document;
    // inferring again from the historical `.gif.encrypt` path would otherwise
    // downgrade this exact APNG sticker to image/gif in updateNewMessage.
    await rm(dynamicPath)
    const echo = {
      ...f.message,
      sendStatus: 2,
      elements: [{
        elementType: 11, elementId: 'market-apng-echo', marketFaceElement: {
          itemType: 6, faceInfo: 1, emojiPackageId: 44, subType: 3, mediaType: 0,
          imageWidth: 320, imageHeight: 180, faceName: '[APNG]', emojiId: 'apng-a',
          key: '', staticFacePath: staticPath,
        },
      }],
    } satisfies MsgRecord
    f.protocolSend.mockImplementation(async () => {
      queueMicrotask(() => f.emitMessages([echo]))
      return { sequence: 1n, clientSequence: 2n, sendTime: 3 }
    })
    const sent = await bridge.send({
      conversationId: 'uid-1715311957', sticker: pack!.stickers[0].reference,
    }, Readable.from([]))
    expect(sent.parts).toMatchObject([{ type: 'sticker', sticker: {
      stickerId: 'market:44:apng-a', format: 'animated', mimeType: 'image/apng',
      reference: { mimeType: 'image/apng' },
    } }])
  })

  it('persists byte-sniffed GIF and APNG market MIME across a bridge restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-market-mime-cache-'))
    tempPaths.push(directory)
    const cacheDir = join(directory, 'mime-cache')
    const detailPath = join(directory, 'pack.json')
    const staticPath = join(directory, 'sticker.png')
    const gifPath = join(directory, 'gif.gif.encrypt')
    const apngPath = join(directory, 'apng.gif.encrypt')
    const gif = Buffer.from('GIF89a-persisted-animation')
    const apng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAYAAADN5B7xAAAACXBIWXMAAAABAAAAAQBPJcTWAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAAMAAAACAAAAAAAAAAAAAEACgAAGya3gAAAABRJREFUeJxj+MPA8J8UzDCqgRYaAJjXviFq8lROAAAAGmZjVEwAAAABAAAADAAAAAgAAAAAAAAAAAABAAoAAIBVXVQAAAAXZmRBVAAAAAJ4nGNgYPj7nzQ8qoEGGgAlJ76BvcErGQAAAABJRU5ErkJggg==',
      'base64',
    )
    await writeFile(detailPath, JSON.stringify({
      name: 'Persistent MIME Pack', isApng: 0,
      imgs: [
        { id: 'gif-a', wWidthInPhone: 200, wHeightInPhone: 200 },
        { id: 'apng-a', wWidthInPhone: 200, wHeightInPhone: 200 },
      ],
    }))
    await writeFile(staticPath, Buffer.from('static'))
    await writeFile(gifPath, gif.map((byte, index) => index % 50 < 20 ? ~byte : byte))
    await writeFile(apngPath, apng.map((byte, index) => index % 50 < 20 ? ~byte : byte))

    const configure = (f: ReturnType<typeof fixture>) => {
      f.msg.fetchMarketEmoticonList.mockResolvedValue({
        result: 0, errMsg: '', marketEmoticonInfo: { roamEmojiTab: {
          timesTamp: 1, segmentFlag: -1,
          ordinaryTabinfoList: [{ epId: 45, wordingId: 1, tabType: 3, tabName: 'Persistent MIME Pack' }],
          magicTabinfoList: [], smallTabinfoList: [], epIds: [45],
        } },
      })
      f.msg.getMarketEmoticonPath.mockImplementation(async (epId, ids, serviceType) => {
        let pathMap = new Map<string, { isExist: boolean, path: string }>()
        if (serviceType === 1) pathMap = new Map([[String(epId), { isExist: true, path: detailPath }]])
        if (serviceType === 3) pathMap = new Map(ids.map((id: string) => [id, { isExist: true, path: staticPath }]))
        if (serviceType === 5) pathMap = new Map(ids.map((id: string) => [
          id, { isExist: existsSync(id === 'gif-a' ? gifPath : apngPath), path: id === 'gif-a' ? gifPath : apngPath },
        ]))
        return { result: 0, errMsg: '', pathMap }
      })
    }

    const firstFixture = fixture()
    configure(firstFixture)
    const first = new QQKernelBridge({ marketStickerMimeCacheDir: cacheDir })
    first.attach(firstFixture.kernel, firstFixture.session, {
      selfUin: '10000', selfUid: 'self', userPath: directory,
    })
    await first.getStickerPacks()
    await expect(first.getStickerPack('45')).resolves.toMatchObject({
      stickers: [
        { stickerId: 'market:45:gif-a', mimeType: 'image/gif', reference: { mimeType: 'image/gif' } },
        { stickerId: 'market:45:apng-a', mimeType: 'image/apng', reference: { mimeType: 'image/apng' } },
      ],
    })
    await expect(readFile(join(cacheDir, '10000.json'), 'utf8')).resolves.toContain(
      '"market:45:apng-a": "image/apng"',
    )

    await Promise.all([rm(gifPath), rm(apngPath)])
    const secondFixture = fixture()
    configure(secondFixture)
    secondFixture.msg.fetchMarketEmoticonAioImage = vi.fn(async () => {
      throw new Error('cached MIME must not redownload the asset')
    })
    const second = new QQKernelBridge({ marketStickerMimeCacheDir: cacheDir })
    second.attach(secondFixture.kernel, secondFixture.session, {
      selfUin: '10000', selfUid: 'self', userPath: directory,
    })
    await second.getStickerPacks()
    await expect(second.getStickerPack('45')).resolves.toMatchObject({
      stickers: [
        { stickerId: 'market:45:gif-a', mimeType: 'image/gif', reference: { mimeType: 'image/gif' } },
        { stickerId: 'market:45:apng-a', mimeType: 'image/apng', reference: { mimeType: 'image/apng' } },
      ],
    })
    expect(secondFixture.msg.fetchMarketEmoticonAioImage).not.toHaveBeenCalled()
  })

  it('byte-sniffs and persists favorite GIF, JPEG, PNG, and APNG MIME through asset open and send echo', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-favorite-mime-cache-'))
    tempPaths.push(directory)
    const cacheDir = join(directory, 'mime-cache')
    const gif = Buffer.from('GIF89a-favorite-animation')
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF-favorite')])
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const apng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAYAAADN5B7xAAAACXBIWXMAAAABAAAAAQBPJcTWAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAAMAAAACAAAAAAAAAAAAAEACgAAGya3gAAAABRJREFUeJxj+MPA8J8UzDCqgRYaAJjXviFq8lROAAAAGmZjVEwAAAABAAAADAAAAAgAAAAAAAAAAAABAAoAAIBVXVQAAAAXZmRBVAAAAAJ4nGNgYPj7nzQ8qoEGGgAlJ76BvcErGQAAAABJRU5ErkJggg==',
      'base64',
    )
    const paths = new Map([
      ['gif-favorite', join(directory, 'gif-wrong.jpg')],
      ['jpeg-favorite', join(directory, 'jpeg-wrong.png')],
      ['png-favorite', join(directory, 'png-animated-hint.gif')],
      ['apng-favorite', join(directory, 'apng-wrong.jpg')],
    ])
    await Promise.all([
      writeFile(paths.get('gif-favorite')!, gif),
      writeFile(paths.get('jpeg-favorite')!, jpeg),
      writeFile(paths.get('png-favorite')!, png),
      writeFile(paths.get('apng-favorite')!, apng),
    ])
    const configure = (f: ReturnType<typeof fixture>) => {
      f.msg.fetchFavEmojiList.mockResolvedValue({
        result: 0, errMsg: '', emojiInfoList: [...paths].map(([resId, path]) => ({
          emoPath: path, emoOriginalPath: path, thumbPath: path,
          isExist: existsSync(path), resId, url: '', md5: resId === 'gif-favorite' ? 'gif-md5' : resId,
          // A false APNG hint must not hide real acTL bytes, while the static
          // PNG filename deliberately carries a misleading animated suffix.
          isAPNG: false, isMarkFace: false, eId: '', epId: '', desc: resId,
        })),
      })
    }

    const firstFixture = fixture()
    configure(firstFixture)
    const first = new QQKernelBridge({ marketStickerMimeCacheDir: cacheDir })
    first.attach(firstFixture.kernel, firstFixture.session, {
      selfUin: '10000', selfUid: 'self', userPath: directory,
    })
    const firstPack = await first.getStickerPack('qq-favorites')
    expect(firstPack).not.toBeNull()
    const firstStickers = firstPack!.stickers
    expect(firstStickers).toMatchObject([
      { stickerId: 'favorite:gif-md5', format: 'animated', mimeType: 'image/gif', reference: { mimeType: 'image/gif', animated: true } },
      { stickerId: 'favorite:jpeg-favorite', format: 'static', mimeType: 'image/jpeg', reference: { mimeType: 'image/jpeg', animated: false } },
      { stickerId: 'favorite:png-favorite', format: 'static', mimeType: 'image/png', reference: { mimeType: 'image/png', animated: false } },
      { stickerId: 'favorite:apng-favorite', format: 'animated', mimeType: 'image/apng', reference: { mimeType: 'image/apng', animated: true } },
    ])
    for (const [index, expected] of [gif, jpeg, png, apng].entries()) {
      const opened = await first.openSticker(firstStickers[index]!.reference)
      const chunks: Buffer[] = []
      for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk))
      expect(Buffer.concat(chunks)).toEqual(expected)
      expect(opened.mimeType).toBe(firstStickers[index]!.mimeType)
    }

    const gifReference = firstStickers[0]!.reference
    firstFixture.protocolSend.mockImplementationOnce(async (chatType, peerUid, peerUin) => {
      queueMicrotask(() => firstFixture.emitSent({
        ...firstFixture.message, chatType, peerUid, peerUin, sendStatus: 2,
        elements: [{ elementType: 2, elementId: 'gif-image', picElement: {
          fileName: 'still-wrong.jpg', fileSize: String(gif.length), sourcePath: paths.get('gif-favorite'),
          fileUuid: 'gif-uuid', fileSubId: '', md5HexStr: 'gif-md5',
          picWidth: 1, picHeight: 1, picSubType: 1,
        } }],
      }))
      return { sequence: 1n, clientSequence: 2n, sendTime: 3 }
    })
    const sent = await first.send({ conversationId: 'uid-1715311957', sticker: gifReference }, Readable.from([]))
    expect(firstFixture.imageUpload).toHaveBeenCalledWith(
      1, 'uid-1715311957', '10000', expect.objectContaining({ picType: 2000 }), expect.anything(),
    )
    expect(sent.parts).toMatchObject([{ type: 'sticker', sticker: {
      stickerId: 'favorite:gif-md5', format: 'animated', mimeType: 'image/gif',
      reference: { mimeType: 'image/gif', animated: true },
    } }])

    const cached = JSON.parse(await readFile(join(cacheDir, '10000.json'), 'utf8')) as {
      mimeTypes: Record<string, string>
    }
    expect(cached.mimeTypes).toMatchObject({
      'favorite:gif-favorite': 'image/gif',
      'favorite:jpeg-favorite': 'image/jpeg',
      'favorite:png-favorite': 'image/png',
      'favorite:apng-favorite': 'image/apng',
    })

    await Promise.all([...paths.values()].map((path) => rm(path)))
    const secondFixture = fixture()
    configure(secondFixture)
    const second = new QQKernelBridge({ marketStickerMimeCacheDir: cacheDir })
    second.attach(secondFixture.kernel, secondFixture.session, {
      selfUin: '10000', selfUid: 'self', userPath: directory,
    })
    await expect(second.getStickerPack('qq-favorites')).resolves.toMatchObject({
      stickers: [
        { stickerId: 'favorite:gif-md5', format: 'animated', mimeType: 'image/gif' },
        { stickerId: 'favorite:jpeg-favorite', format: 'static', mimeType: 'image/jpeg' },
        { stickerId: 'favorite:png-favorite', format: 'static', mimeType: 'image/png' },
        { stickerId: 'favorite:apng-favorite', format: 'animated', mimeType: 'image/apng' },
      ],
    })
  })

  it('maps every QQ expression picture subtype as a sticker and keeps only normal/QZone pictures as media', async () => {
    const f = fixture()
    f.message.elements = Array.from({ length: 14 }, (_, picSubType) => ({
      elementType: 2,
      elementId: `picture-${picSubType}`,
      picElement: {
        fileName: `${picSubType}.png`, fileSize: '4', picWidth: 32, picHeight: 32,
        md5HexStr: `md5-${picSubType}`, fileUuid: `uuid-${picSubType}`, fileSubId: '', picSubType,
      },
    }))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const [message] = (await bridge.getHistory(bridge.getConversation('uid-1715311957'))).messages
    expect(message.parts.filter((part) => part.type === 'media')).toMatchObject([
      { media: { name: '0.png' } }, { media: { name: '5.png' } },
    ])
    expect(message.parts.filter((part) => part.type === 'sticker')).toHaveLength(12)
  })

  it('does not expose a QQ thumbnail path as the original image', async () => {
    const f = fixture()
    f.message.elements = [{
      elementType: 2, elementId: 'picture-with-thumb',
      picElement: {
        fileName: 'original.png', fileSize: '1024', picWidth: 32, picHeight: 32,
        md5HexStr: 'image-md5', fileUuid: 'image-uuid', fileSubId: '', picSubType: 0,
        sourcePath: '/qq/cache/original.png',
        originImageUrl: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=image&rkey=expired',
        thumbPath: new Map([[0, '/tmp/incomplete-thumbnail.png']]),
      },
    }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const [message] = (await bridge.getHistory(bridge.getConversation('uid-1715311957'))).messages
    expect(message.parts).toMatchObject([{
      type: 'media', media: { locator: {
        filePath: undefined, fileUuid: 'image-uuid',
        originImageUrl: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=image&rkey=expired',
      } },
    }])
  })

  it('exposes QQ\'s 720-tier image as a remote direct-link preview without reading thumbPath', async () => {
    const f = fixture()
    f.message.elements = [{
      elementType: 2, elementId: 'picture-with-native-tiers',
      picElement: {
        fileName: 'original.jpg', fileSize: '320332', picWidth: 2832, picHeight: 1280,
        md5HexStr: 'image-md5', fileUuid: 'image-uuid', fileSubId: '', picSubType: 0,
        thumbFileSize: 82341,
        originImageUrl: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=image&rkey=expired',
        thumbPath: new Map([[0, '/missing/image_0.jpg'], [720, '/missing/image_720.jpg']]),
      },
    }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const [message] = (await bridge.getHistory(bridge.getConversation('uid-1715311957'))).messages
    const part = message.parts[0]
    if (part?.type !== 'media' || !part.media.preview) throw new Error('expected native image preview')
    expect(part.media).toMatchObject({
      width: 2832,
      height: 1280,
      preview: {
        width: 1280, height: 579, size: 82341,
        locator: {
          fileName: 'original.jpg', filePath: undefined, fileSize: '82341', imageSpec: 720,
          originImageUrl: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=image&rkey=expired',
        },
      },
      locator: { filePath: undefined, fileUuid: 'image-uuid', imageSpec: 0 },
    })
    await expect(bridge.openMedia(part.media.preview.locator)).resolves.toBeUndefined()
  })

  it('maps animated pictures as animated stickers even with a normal picture subtype', async () => {
    const f = fixture()
    f.message.elements = [{
      elementType: 2, elementId: 'animated-picture',
      picElement: {
        fileName: 'expression.jpg', fileSize: '4', picWidth: 32, picHeight: 32,
        md5HexStr: 'animated-md5', fileUuid: 'animated-uuid', fileSubId: '', picSubType: 0, picType: 2000,
      },
    }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const [message] = (await bridge.getHistory(bridge.getConversation('uid-1715311957'))).messages
    expect(message.parts).toMatchObject([{
      type: 'sticker', sticker: { format: 'animated', mimeType: 'image/apng' },
    }])
  })

  it('accepts repeated sticker catalog segment markers like the QQ client', async () => {
    const f = fixture()
    f.msg.fetchMarketEmoticonList
      .mockResolvedValueOnce({
        result: 0, errMsg: '', marketEmoticonInfo: { roamEmojiTab: {
          timesTamp: 1, segmentFlag: 0,
          ordinaryTabinfoList: [{ epId: 41, wordingId: 0, tabType: 0, tabName: 'First' }],
          magicTabinfoList: [], smallTabinfoList: [], epIds: [41],
        } },
      })
      .mockResolvedValueOnce({
        result: 0, errMsg: '', marketEmoticonInfo: { roamEmojiTab: {
          timesTamp: 2, segmentFlag: 0,
          ordinaryTabinfoList: [{ epId: 42, wordingId: 0, tabType: 0, tabName: 'Second' }],
          magicTabinfoList: [], smallTabinfoList: [], epIds: [42],
        } },
      })
      .mockResolvedValueOnce({
        result: 0, errMsg: '', marketEmoticonInfo: { roamEmojiTab: {
          timesTamp: 3, segmentFlag: -1,
          ordinaryTabinfoList: [{ epId: 43, wordingId: 0, tabType: 0, tabName: 'Last' }],
          magicTabinfoList: [], smallTabinfoList: [], epIds: [43],
        } },
      })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getStickerPacks()).resolves.toMatchObject({
      packs: [
        { packId: 'qq-favorites', count: 0 },
        { packId: '41' }, { packId: '42' }, { packId: '43' },
      ],
    })
    expect(f.msg.fetchMarketEmoticonList).toHaveBeenNthCalledWith(2, 1, 0)
    expect(f.msg.fetchMarketEmoticonList).toHaveBeenNthCalledWith(3, 2, 0)
  })

  it('uses the current QQ bottom emoji table and exposes visible market packs', async () => {
    const f = fixture()
    f.msg.fetchBottomEmojiTableList = vi.fn()
      .mockResolvedValueOnce({
        result: 0, errMsg: '', marketEmoticonInfo: {
          segmentFlag: 7,
          emojiNewTabs: [
            { epId: 51, wordingId: 1, bottomEmojitabType: 0, tabName: 'Installed', isHide: false },
            { epId: 52, wordingId: 2, bottomEmojitabType: 0, tabName: 'Hidden', isHide: true },
            { epId: 2, wordingId: 3, bottomEmojitabType: 6, tabName: 'QQ Faces', isHide: false },
          ],
        },
      })
      .mockResolvedValueOnce({
        result: 0, errMsg: '', marketEmoticonInfo: {
          segmentFlag: -1,
          emojiNewTabs: [
            { epId: 53, wordingId: 4, bottomEmojitabType: 0, tabName: 'Second', isHide: false },
          ],
        },
      })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getStickerPacks()).resolves.toMatchObject({
      packs: [
        { packId: 'qq-favorites', title: 'QQ 收藏表情', count: 0 },
        { packId: '51', title: 'Installed' },
        { packId: '53', title: 'Second' },
      ],
    })
    expect(f.msg.fetchBottomEmojiTableList).toHaveBeenNthCalledWith(2, {
      commonReqInfo: { appVersion: '', businessId: 0 }, timeStamp: 0, segmentFlag: 7,
    })
    expect(f.msg.fetchMarketEmoticonList).not.toHaveBeenCalled()
  })

  it('falls back to the roam market table when the current bottom table is empty', async () => {
    const f = fixture()
    f.msg.fetchBottomEmojiTableList = vi.fn(async () => ({
      result: 0, errMsg: '', marketEmoticonInfo: {
        segmentFlag: -1, emojiNewTabs: [],
      },
    }))
    f.msg.fetchMarketEmoticonList.mockResolvedValue({
      result: 0, errMsg: '', marketEmoticonInfo: { roamEmojiTab: {
        timesTamp: 1, segmentFlag: -1,
        ordinaryTabinfoList: [{ epId: 11474, wordingId: 9, tabType: 3, tabName: 'Installed Market Pack' }],
        magicTabinfoList: [], smallTabinfoList: [], epIds: [11474],
      } },
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getStickerPacks()).resolves.toMatchObject({
      packs: [
        { packId: 'qq-favorites', title: 'QQ 收藏表情', count: 0 },
        { packId: '11474', title: 'Installed Market Pack' },
      ],
    })
    expect(f.msg.fetchBottomEmojiTableList).toHaveBeenCalledTimes(1)
    expect(f.msg.fetchMarketEmoticonList).toHaveBeenCalledWith(0, 0)
  })

  it('accepts installed market tabs returned inside the current API roam table', async () => {
    const f = fixture()
    f.msg.fetchBottomEmojiTableList = vi.fn(async () => ({
      result: 0, errMsg: '', marketEmoticonInfo: {
        segmentFlag: -1, emojiNewTabs: [], roamEmojiTab: {
          timesTamp: 1, segmentFlag: -1,
          ordinaryTabinfoList: [{ epId: 11474, wordingId: 9, tabType: 3, tabName: 'Nested Installed Pack' }],
          magicTabinfoList: [], smallTabinfoList: [], epIds: [11474],
        },
      },
    }))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getStickerPacks()).resolves.toMatchObject({
      packs: [
        { packId: 'qq-favorites' },
        { packId: '11474', title: 'Nested Installed Pack' },
      ],
    })
    expect(f.msg.fetchMarketEmoticonList).not.toHaveBeenCalled()
  })

  it('lists and mutates QQ favorite stickers through the native collection', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-favorite-sticker-'))
    tempPaths.push(directory)
    const path = join(directory, 'favorite.png')
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    await writeFile(path, png)
    f.msg.fetchFavEmojiList.mockResolvedValue({
      result: 0, errMsg: '', emojiInfoList: [{
        emoPath: path, isExist: true, resId: 'fav-res', url: 'https://cdn.example/fav-res.png', md5: 'fav-md5',
        emoOriginalPath: path, thumbPath: path, isAPNG: false, isMarkFace: false,
        eId: '', epId: '', desc: 'Saved image',
      }],
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })

    const page = await bridge.getSavedStickers()
    expect(page.stickers).toMatchObject([{
      stickerId: 'favorite:fav-md5', format: 'static', width: 1, height: 1,
    }])
    expect(f.msg.fetchFavEmojiList).toHaveBeenCalledWith('', 200, true, true)
    const reference = page.stickers[0].reference
    expect(reference).toMatchObject({ url: 'https://cdn.example/fav-res.png' })
    await bridge.setSavedSticker(reference, true)
    expect(f.msg.addFavEmoji).toHaveBeenCalledWith(expect.objectContaining({
      emojiPath: path, isMarkFace: false, md5: 'fav-md5',
    }))
    await bridge.setSavedSticker(reference, false)
    expect(f.msg.deleteFavEmoji).toHaveBeenCalledWith(['fav-res'])
  })

  it('identifies a favorite sticker by its content so messages and the collection agree', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-favorite-identity-'))
    tempPaths.push(directory)
    const path = join(directory, 'favorite.png')
    await writeFile(path, Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ))
    f.msg.fetchFavEmojiList.mockResolvedValue({
      result: 0, errMsg: '', emojiInfoList: [{
        emoPath: path, isExist: true,
        resId: '1715311957_0_0_0_6D08089772D24F738EB24FE80271208A_0_0',
        url: '', md5: '6D08089772D24F738EB24FE80271208A',
        emoOriginalPath: path, thumbPath: path, isAPNG: false, isMarkFace: false,
        eId: '', epId: '', desc: 'Saved image',
      }],
    })
    // 同一条收藏在收藏列表里带 resId，在消息元素里只带小写 md5；两边必须派生同一个 sticker id，
    // 否则同一个表情会拿到两个 document id（最近使用出现重复、旧的那个还发不出去）。
    f.message.elements = [{
      elementType: 2, elementId: 'favorite-image',
      picElement: {
        fileName: 'favorite.png', fileSize: '4', picWidth: 1, picHeight: 1,
        md5HexStr: '6d08089772d24f738eb24fe80271208a',
        fileUuid: 'favorite-uuid', fileSubId: '', picSubType: 1, sourcePath: path,
      },
    }]
    const attach = () => {
      const bridge = new QQKernelBridge()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
      return bridge
    }

    // 每种历史 id 形态都在冷缓存下各自解析一次，避免靠前一次调用留下的别名蒙混过关。
    for (const stickerId of [
      'favorite:6d08089772d24f738eb24fe80271208a',
      'favorite:6D08089772D24F738EB24FE80271208A',
      'favorite:1715311957_0_0_0_6D08089772D24F738EB24FE80271208A_0_0',
    ]) {
      await expect(attach().getSticker(stickerId)).resolves.toMatchObject({
        stickerId: 'favorite:6d08089772d24f738eb24fe80271208a',
        reference: { md5: '6D08089772D24F738EB24FE80271208A' },
      })
    }

    const bridge = attach()
    const [message] = (await bridge.getHistory(bridge.getConversation('uid-1715311957'))).messages
    expect(message.parts).toContainEqual(expect.objectContaining({
      type: 'sticker',
      sticker: expect.objectContaining({ stickerId: 'favorite:6d08089772d24f738eb24fe80271208a' }),
    }))
    await expect(bridge.getStickerPack('qq-favorites')).resolves.toMatchObject({
      stickers: [{ stickerId: 'favorite:6d08089772d24f738eb24fe80271208a', packId: 'qq-favorites' }],
    })
  })

  it('derives a favorite sticker id from the md5 embedded in its resId', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-favorite-resid-md5-'))
    tempPaths.push(directory)
    const path = join(directory, 'favorite.png')
    await writeFile(path, Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ))
    // QQ 不一定会填 `md5` 字段，但 resId 的 `<uin>_0_0_0_<MD5>_0_0` 中间那段就是它。
    f.msg.fetchFavEmojiList.mockResolvedValue({
      result: 0, errMsg: '', emojiInfoList: [{
        emoPath: path, isExist: true,
        resId: '1715311957_0_0_0_6D08089772D24F738EB24FE80271208A_0_0', url: '', md5: '',
        emoOriginalPath: path, thumbPath: path, isAPNG: false, isMarkFace: false,
        eId: '', epId: '', desc: 'Saved image',
      }],
    })
    const attach = () => {
      const bridge = new QQKernelBridge()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
      return bridge
    }

    await expect(attach().getSavedStickers()).resolves.toMatchObject({
      stickers: [{ stickerId: 'favorite:6d08089772d24f738eb24fe80271208a' }],
    })
    // 冷缓存下拿历史 resId 形态来查，也要靠 resId 里的 md5 命中同一条收藏。
    await expect(attach().getSticker(
      'favorite:1715311957_0_0_0_6D08089772D24F738EB24FE80271208A_0_0',
    )).resolves.toMatchObject({ stickerId: 'favorite:6d08089772d24f738eb24fe80271208a' })
  })

  it('probes and caches missing remote favorite dimensions without downloading the full asset', async () => {
    const f = fixture()
    const png = completePng(512, 286)
    const gif = Buffer.alloc(10)
    gif.write('GIF89a', 0, 'ascii')
    gif.writeUInt16LE(320, 6)
    gif.writeUInt16LE(180, 8)
    f.msg.fetchFavEmojiList.mockResolvedValue({
      result: 0, errMsg: '', emojiInfoList: [{
        emoPath: '', isExist: false, resId: 'remote-png', url: 'https://cdn.example/remote.png', md5: 'png-md5',
        emoOriginalPath: '', thumbPath: '', isAPNG: false, isMarkFace: false,
        eId: '', epId: '', desc: 'Wide PNG',
      }, {
        emoPath: '', isExist: false, resId: 'remote-gif', url: 'https://cdn.example/remote.gif', md5: 'gif-md5',
        emoOriginalPath: '', thumbPath: '', isAPNG: false, isMarkFace: false,
        eId: '', epId: '', desc: 'Wide GIF',
      }],
    })
    const fetchAsset = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const bytes = String(input).endsWith('.gif') ? gif : png
      const total = String(input).endsWith('.gif') ? 98_765 : 12_345
      return new Response(bytes, {
        status: 206,
        headers: {
          'content-type': String(input).endsWith('.gif') ? 'image/gif' : 'image/png',
          'content-range': `bytes 0-${bytes.length - 1}/${total}`,
        },
      })
    })
    vi.stubGlobal('fetch', fetchAsset)
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const first = await bridge.getSavedStickers()
    const second = await bridge.getSavedStickers()

    expect(first.stickers).toMatchObject([{
      stickerId: 'favorite:png-md5', format: 'static', mimeType: 'image/png',
      width: 512, height: 286, size: 12_345, version: 2,
      reference: { width: 512, height: 286, size: 12_345, mimeType: 'image/png' },
    }, {
      stickerId: 'favorite:gif-md5', format: 'animated', mimeType: 'image/gif',
      width: 320, height: 180, size: 98_765, version: 2,
      reference: { width: 320, height: 180, size: 98_765, mimeType: 'image/gif' },
    }])
    expect(second.stickers).toMatchObject(first.stickers)
    expect(fetchAsset).toHaveBeenCalledTimes(2)
    for (const [, init] of fetchAsset.mock.calls) {
      expect(init).toMatchObject({ headers: { range: 'bytes=0-262143' } })
      expect(init?.signal).toBeInstanceOf(AbortSignal)
    }
  })

  it('keeps an unavailable remote favorite in the collection when metadata probing fails', async () => {
    const f = fixture()
    f.msg.fetchFavEmojiList.mockResolvedValue({
      result: 0, errMsg: '', emojiInfoList: [{
        emoPath: '', isExist: false, resId: 'unavailable', url: 'https://cdn.example/unavailable.png', md5: '',
        emoOriginalPath: '', thumbPath: '', isAPNG: false, isMarkFace: false,
        eId: '', epId: '', desc: 'Unavailable',
      }],
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getSavedStickers()).resolves.toMatchObject({
      stickers: [{ stickerId: 'favorite:unavailable', width: undefined, height: undefined }],
    })
  })

  it('refreshes only the first page of the native QQ favorite collection', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await bridge.getSavedStickers(undefined, 40)
    await bridge.getSavedStickers('next-favorite', 40)

    expect(f.msg.fetchFavEmojiList).toHaveBeenNthCalledWith(1, '', 40, true, true)
    expect(f.msg.fetchFavEmojiList).toHaveBeenNthCalledWith(2, 'next-favorite', 40, true, false)
  })

  it('stages favorite stickers with their final subtype and preserves the collection file', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-favorite-send-'))
    tempPaths.push(directory)
    const sourcePath = join(directory, 'favorite.png')
    const nativePath = join(directory, 'native', 'favorite.png')
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    await writeFile(sourcePath, png)
    await mkdir(join(directory, 'native'))
    await writeFile(nativePath, Buffer.from('stale cache entry'))
    f.msg.getRichMediaFilePath.mockReturnValue(nativePath)
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })

    await bridge.send({
      conversationId: 'uid-1715311957',
      sticker: {
        kind: 'favorite', resId: 'fav-res', path: sourcePath, name: 'favorite.png',
        width: 1, height: 1, animated: false,
      },
    }, Readable.from([]))

    expect(f.msg.getRichMediaFilePath).not.toHaveBeenCalled()
    expect(f.imageUpload).toHaveBeenCalledWith(
      1, 'uid-1715311957', '10000', expect.objectContaining({
        name: 'favorite.png', size: png.length, picSubType: 1,
        md5: 'e44e7ecfec99356632c13cd3eaa3e250',
      }), expect.anything(),
    )
    expect(f.protocolSend).toHaveBeenCalledWith(
      1, 'uid-1715311957', '1715311957', [expect.objectContaining({ kind: 'image' })], 'self',
    )
    expect(f.msg.sendMsg).not.toHaveBeenCalled()
    expect(f.sentBodies).toEqual([png])
    await expect(readFile(sourcePath)).resolves.toEqual(png)
  })

  it('downloads and stages a remote-only favorite sticker before native send', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-remote-favorite-send-'))
    tempPaths.push(directory)
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const fetch = vi.fn(async () => new Response(png, {
      headers: { 'content-type': 'image/png', 'content-length': String(png.length) },
    }))
    vi.stubGlobal('fetch', fetch)
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })

    await bridge.send({
      conversationId: 'uid-1715311957',
      sticker: {
        kind: 'favorite', resId: 'remote-favorite', path: join(directory, 'missing.png'),
        url: 'https://cdn.example/remote-favorite.png', name: 'remote-favorite.png', animated: false,
      },
    }, Readable.from([]))

    expect(fetch).toHaveBeenCalledWith('https://cdn.example/remote-favorite.png')
    expect(f.imageUpload).toHaveBeenCalledWith(
      1, 'uid-1715311957', '10000', expect.objectContaining({
        name: 'remote-favorite.png', size: png.length, picSubType: 1,
        md5: 'e44e7ecfec99356632c13cd3eaa3e250', picType: 1001,
      }), expect.anything(),
    )
    expect(f.sentBodies).toEqual([png])
  })

  it.each(['', ' \t '])('fails closed for blank user ID %j', async (uid) => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.uix.getUin.mockClear()
    f.profile.getUserSimpleInfo.mockClear()

    await expect(bridge.getUser(uid)).resolves.toBeUndefined()

    expect(f.uix.getUin).not.toHaveBeenCalled()
    expect(f.profile.getUserSimpleInfo).not.toHaveBeenCalled()
  })

  it('filters blank UIDs from the buddy snapshot', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitBuddyList([{ buddyList: [
      { uid: '', uin: '1', nick: 'Empty', remark: '', avatarUrl: '' },
      { uid: ' \t ', uin: '2', nick: 'Blank', remark: '', avatarUrl: '' },
      { uid: 'friend', uin: '3', nick: 'Friend', remark: '', avatarUrl: '' },
    ] }])

    await expect(bridge.getContacts()).resolves.toMatchObject({
      users: expect.arrayContaining([expect.objectContaining({ id: 'friend' })]),
    })
    const users = (bridge as unknown as { users: Map<string, unknown> }).users
    expect(users.has('')).toBe(false)
    expect(users.has(' \t ')).toBe(false)
  })

  it('returns every buddy as a contact without adding the full buddy list to dialogs', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitBuddyList([{ buddyList: [
      { uid: 'friend-a', uin: '1', nick: 'A', remark: '', avatarUrl: '' },
      { uid: 'friend-b', uin: '2', nick: 'B', remark: '', avatarUrl: '' },
    ] }])
    f.emitBuddyInfo(new Map([
      ['friend-a', { uid: 'friend-a', uin: '1', nick: 'Updated A', remark: '', avatarUrl: '' }],
      ['stranger', { uid: 'stranger', uin: '999', nick: 'Seen in a group', remark: '', avatarUrl: '' }],
    ]))
    const contacts = await bridge.getContacts()
    expect(contacts.users.map((user) => user.id)).toEqual(['self', 'friend-a', 'friend-b'])
    expect(contacts.users.find((user) => user.id === 'friend-a')?.name).toBe('nick-friend-a')
    const dialogs = await bridge.getDialogs()
    expect(dialogs.conversations.map((item) => item.id)).toEqual(['uid-1715311957'])

    f.emitBuddyList([{ buddyList: [
      { uid: 'friend-a', uin: '1', nick: 'A', remark: '', avatarUrl: '' },
    ] }])
    await expect(bridge.getContacts()).resolves.toMatchObject({
      users: [{ id: 'self' }, { id: 'friend-a' }],
    })
  })

  it.each([
    ['placeholder-undefined', '10001', ' \tUnDeFiNeD '],
    ['placeholder-null', '10002', ' NuLl '],
  ])('does not expose a literal placeholder name through getContacts or getUser', async (uid, uin, name) => {
    const f = fixture()
    f.buddy.getBuddyNick.mockReturnValue(new Map())
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitBuddyList([{ buddyList: [{ uid, uin, nick: name, remark: '', avatarUrl: '' }] }])

    await expect(bridge.getContacts()).resolves.toMatchObject({
      users: expect.arrayContaining([expect.objectContaining({ id: uid, name: uin })]),
    })
    const user = await bridge.getUser(uid)
    if (!user) throw new Error(`Expected getUser(${uid}) to return a user`)
    expect(user).toMatchObject({ id: uid })
    expect(user.name.trim().toLowerCase()).not.toMatch(/^(undefined|null)$/)
  })

  it('exposes the verified QQ group message mask values', () => {
    expect(GroupMsgMask).toMatchObject({
      UNSPECIFIED: 0,
      NOTIFY: 1,
      ASSISTANT: 2,
      SHIELD: 3,
      RECEIVE: 4,
    })
  })

  it('caches the group message mask callback for group conversations', () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    expect(f.group.getGroupMsgMask).toHaveBeenCalledTimes(1)
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.RECEIVE }])

    expect(bridge.getConversation('1058754719')).toMatchObject({
      kind: 'group', groupMsgMask: GroupMsgMask.RECEIVE,
    })
  })

  it.each(['mask-before-profile', 'profile-before-mask'] as const)(
    'materializes an assistant group when masks arrive %s',
    async (order) => {
      const f = fixture()
      const bridge = new QQKernelBridge()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      const group = { groupCode: '1058754719', groupName: 'Bridge Test Group' }
      const mask = [{ groupCode: group.groupCode, msgMask: GroupMsgMask.ASSISTANT }]

      if (order === 'mask-before-profile') {
        f.emitGroupMsgMasks(mask)
        f.emitGroupList([group])
      } else {
        f.emitGroupList([group])
        f.emitGroupMsgMasks(mask)
      }

      await expect(bridge.getDialogs()).resolves.toMatchObject({
        conversations: [expect.objectContaining({
          id: group.groupCode,
          kind: 'group',
          title: group.groupName,
          groupMsgMask: GroupMsgMask.ASSISTANT,
        })],
      })
    },
  )

  it('waits for a delayed group mask callback before returning the first dialog page', async () => {
    const f = fixture()
    f.group.getGroupMsgMask.mockImplementation(async () => {
      setTimeout(() => f.emitGroupMsgMasks([
        { groupCode: '1058754719', msgMask: GroupMsgMask.ASSISTANT },
      ]), 25)
      return { result: 0, errMsg: 'success' }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitGroupList([{ groupCode: '1058754719', groupName: 'Delayed Assistant Group' }])

    await expect(bridge.getDialogs()).resolves.toMatchObject({
      conversations: expect.arrayContaining([expect.objectContaining({
        id: '1058754719', groupMsgMask: GroupMsgMask.ASSISTANT,
      })]),
    })
  })

  it('retries a failed initial group mask request within the same initialization', async () => {
    const f = fixture()
    let calls = 0
    f.group.getGroupMsgMask.mockImplementation(async () => {
      calls++
      if (calls === 1) return { result: -1, errMsg: 'retry' }
      queueMicrotask(() => f.emitGroupMsgMasks([
        { groupCode: '1058754719', msgMask: GroupMsgMask.ASSISTANT },
      ]))
      return { result: 0, errMsg: 'success' }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitGroupList([{ groupCode: '1058754719', groupName: 'Retried Assistant Group' }])

    await expect(bridge.getDialogs()).resolves.toMatchObject({
      conversations: [expect.objectContaining({ id: '1058754719' })],
    })
    expect(calls).toBe(2)
  })

  it('retries group masks on a later contact refresh after initial failures', async () => {
    const f = fixture()
    let calls = 0
    f.group.getGroupMsgMask.mockImplementation(async () => {
      calls++
      if (calls <= 2) return { result: -1, errMsg: 'retry' }
      queueMicrotask(() => f.emitGroupMsgMasks([
        { groupCode: '1058754719', msgMask: GroupMsgMask.ASSISTANT },
      ]))
      return { result: 0, errMsg: 'success' }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitGroupList([{ groupCode: '1058754719', groupName: 'Later Assistant Group' }])
    await new Promise<void>((resolve) => setImmediate(resolve))

    await bridge.refreshContacts()

    expect(calls).toBe(3)
    await expect(bridge.getDialogs()).resolves.toMatchObject({
      conversations: expect.arrayContaining([expect.objectContaining({ id: '1058754719' })]),
    })
  })

  it('removes only assistant-materialized groups when their mask changes', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.ASSISTANT }])
    f.emitGroupList([{ groupCode: '1058754719', groupName: 'Assistant Group' }])
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.NOTIFY }])

    await expect(bridge.getDialogs()).resolves.not.toMatchObject({
      conversations: [expect.objectContaining({ id: '1058754719' })],
    })
  })

  it('removes assistant-materialized groups when a profile mask leaves assistant', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.ASSISTANT }])
    f.emitGroupList([{ groupCode: '1058754719', groupName: 'Assistant Group' }])
    f.emitGroupList([{
      groupCode: '1058754719', groupName: 'Assistant Group', cmdUinMsgMask: GroupMsgMask.NOTIFY,
    }])

    await expect(bridge.getDialogs()).resolves.not.toMatchObject({
      conversations: [expect.objectContaining({ id: '1058754719' })],
    })
  })

  it('keeps recent groups when their assistant mask changes', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '1058754719', peerUin: '1058754719', peerName: 'Recent Group',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'm1', msgTime: '1800000000',
        senderUid: 'member', senderUin: '42', abstractContent: [],
      }],
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.ASSISTANT }])
    f.emitGroupList([{ groupCode: '1058754719', groupName: 'Recent Group' }])
    await bridge.refreshContacts()
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.NOTIFY }])

    await expect(bridge.getDialogs()).resolves.toMatchObject({
      conversations: expect.arrayContaining([expect.objectContaining({
        id: '1058754719', groupMsgMask: GroupMsgMask.NOTIFY,
      })]),
    })
  })

  it('keeps explicitly resolved groups when their assistant mask changes', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.ASSISTANT }])
    f.emitGroupList([{ groupCode: '1058754719', groupName: 'Resolved Group' }])
    await bridge.resolveConversation(2, '1058754719')
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.NOTIFY }])

    await expect(bridge.getDialogs()).resolves.toMatchObject({
      conversations: expect.arrayContaining([expect.objectContaining({
        id: '1058754719', groupMsgMask: GroupMsgMask.NOTIFY,
      })]),
    })
  })

  it('preserves unknown raw masks and ignores incomplete callback items', () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitGroupMsgMasks([
      { groupCode: '1058754719', msgMask: 99 },
      { groupCode: 'incomplete' },
      { msgMask: GroupMsgMask.ASSISTANT },
    ])
    f.emitGroupList([{
      groupCode: '2000000000', groupName: 'Unknown Profile Mask', cmdUinMsgMask: 98,
    }])

    expect(bridge.getConversation('1058754719')).toMatchObject({ groupMsgMask: 99 })
    expect(bridge.getConversation('2000000000')).toMatchObject({ groupMsgMask: 98 })
  })

  it('setGroupMsgMask updates the cache and conversation immediately on success', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitGroupList([{ groupCode: '1058754719', groupName: 'Bridge Test Group' }])
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.NOTIFY }])

    await bridge.setGroupMsgMask('1058754719', GroupMsgMask.SHIELD)

    expect(f.group.setGroupMsgMask).toHaveBeenCalledWith('1058754719', GroupMsgMask.SHIELD)
    expect(bridge.getConversation('1058754719')).toMatchObject({
      id: '1058754719',
      kind: 'group',
      groupMsgMask: GroupMsgMask.SHIELD,
    })
  })

  it('setGroupMsgMask leaves the assistant materialization path when leaving ASSISTANT', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.ASSISTANT }])
    f.emitGroupList([{ groupCode: '1058754719', groupName: 'Assistant Group' }])

    await bridge.setGroupMsgMask('1058754719', GroupMsgMask.NOTIFY)

    expect(bridge.getConversation('1058754719')).toMatchObject({
      id: '1058754719',
      groupMsgMask: GroupMsgMask.NOTIFY,
    })
  })

  it('setGroupMsgMask throws when the native setter fails and keeps the prior mask', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitGroupList([{ groupCode: '1058754719', groupName: 'Bridge Test Group' }])
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.NOTIFY }])
    f.group.setGroupMsgMask.mockResolvedValue({ result: -1, errMsg: 'denied' })

    await expect(bridge.setGroupMsgMask('1058754719', GroupMsgMask.SHIELD))
      .rejects.toThrow(/setGroupMsgMask: denied \(-1\)/)
    expect(bridge.getConversation('1058754719')).toMatchObject({ groupMsgMask: GroupMsgMask.NOTIFY })
  })

  it('setGroupMsgMask throws a clear error when the native setter is unavailable', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.group.setGroupMsgMask = undefined as unknown as typeof f.group.setGroupMsgMask

    await expect(bridge.setGroupMsgMask('1058754719', GroupMsgMask.SHIELD))
      .rejects.toThrow(/setGroupMsgMask/)
  })

  it('setGroupMsgMask defers to a later listener callback without double-applying the local value', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitGroupList([{ groupCode: '1058754719', groupName: 'Bridge Test Group' }])
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.NOTIFY }])

    await bridge.setGroupMsgMask('1058754719', GroupMsgMask.SHIELD)
    // Native callback arrives later with the authoritative value; it overwrites.
    f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.RECEIVE }])

    expect(bridge.getConversation('1058754719')).toMatchObject({ groupMsgMask: GroupMsgMask.RECEIVE })
  })

  it('refreshes a placeholder group dialog title through getDialogs', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '1058754719', peerUin: '1058754719', peerName: ' NuLl ', remark: '',
        avatarUrl: '', unreadCnt: '0', msgId: 'm1', msgTime: '1800000000', senderUid: 'member', senderUin: '42',
        abstractContent: [],
      }],
    })
    f.group.getGroupDetailInfo.mockImplementation(async (groupCode, _source) => {
      f.emitGroupDetail({ groupCode, groupName: 'Bridge Test Group' })
      return { result: 0, errMsg: '' }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const dialogs = await bridge.getDialogs()

    expect(f.group.getGroupDetailInfo).toHaveBeenCalledWith('1058754719', 5)
    expect(dialogs.conversations).toContainEqual(expect.objectContaining({
      id: '1058754719', title: 'Bridge Test Group',
    }))
  })

  it('keeps the canonical group name and avatar on message events', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.resolveConversation(2, '1058754719')
    f.emitGroupList([{ groupCode: '1058754719', groupName: 'Bridge Test Group' }])
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitReceived([{
      ...f.message,
      msgId: 'group-incoming',
      chatType: 2,
      sendType: 0,
      senderUid: 'member',
      senderUin: '42',
      peerUid: '1058754719',
      peerUin: '1058754719',
      peerName: '',
      sendNickName: 'Personal Name',
      sendMemberName: 'Group Alias',
    }])

    await expect(events.next()).resolves.toMatchObject({
      value: {
        type: 'message',
        conversation: {
          id: '1058754719',
          title: 'Bridge Test Group',
          avatar: { id: 'avatar:group:1058754719', locator: { filePath: avatarFixturePath } },
        },
        message: {
          sender: {
            id: 'member',
            numericId: '42',
            name: 'Personal Name',
            alias: 'Group Alias',
            avatar: { locator: { avatarUin: '42' } },
          },
        },
      },
    })
  })

  it('resolves UID-scoped avatars for opaque senders in fetched history', async () => {
    const f = fixture()
    f.setAvatarUrl('history-member', 'https://thirdqq.qlogo.cn/avatar/history-member/140')
    const historyRecord: MsgRecord = {
      ...f.message,
      msgId: 'history-opaque-sender',
      chatType: 2,
      peerUid: '1058754719',
      peerUin: '1058754719',
      senderUid: 'history-member',
      senderUin: '',
      sendNickName: '历史成员',
      sendMemberName: '',
    }
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [historyRecord] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const history = await bridge.getHistory(bridge.getConversation('1058754719'))

    expect(history.messages[0]?.sender).toMatchObject({
      id: 'history-member',
      avatar: {
        locator: {
          avatarUrl: 'https://thirdqq.qlogo.cn/avatar/history-member/140',
          peerUid: 'history-member',
        },
      },
    })
    expect(f.buddy.getAvatarUrl).toHaveBeenCalledWith(['history-member'], 2)
  })

  it('replays events emitted after the last acknowledged stream event', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const firstQueue = bridge.subscribe()
    const firstEvents = firstQueue[Symbol.asyncIterator]()

    f.emitReceived([{ ...f.message, msgId: 'replay-1', msgSeq: '101' }])
    const first = await firstEvents.next()
    expect(first.done).toBe(false)
    const lastEventId = bridge.eventId(first.value!)
    expect(lastEventId).toBeTruthy()
    bridge.unsubscribe(firstQueue)

    f.emitReceived([{ ...f.message, msgId: 'replay-2', msgSeq: '102' }])
    const replayed = bridge.subscribe(lastEventId)[Symbol.asyncIterator]()
    await expect(replayed.next()).resolves.toMatchObject({
      value: { type: 'message', message: { id: 'replay-2', msgSeq: '102' } },
    })
  })

  it('keeps a group member personal name and alias separate and uses a QQNT direct avatar URL on profile resolve', async () => {
    const f = fixture()
    f.setAvatarUrl('member', 'https://thirdqq.qlogo.cn/avatar/member/140')
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const page = await bridge.getMembers(bridge.getConversation('1058754719'))
    expect(page.members).toMatchObject([{
      user: {
        id: 'member',
        numericId: '42',
        name: 'Personal Name',
        alias: 'Group Alias',
        avatar: {
          id: 'avatar:user:member',
          mimeType: 'image/jpeg',
          locator: { avatarUin: '42' },
        },
      },
    }])
    await expect(bridge.getUser('member')).resolves.toMatchObject({
      id: 'member',
      name: 'Personal Name',
      avatar: { locator: { avatarUrl: 'https://thirdqq.qlogo.cn/avatar/member/140' } },
    })
  })

  it('prefers the UID-scoped QQNT avatar URL over the legacy UIN qlogo endpoint', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    f.setAvatarUrl('special-avatar', 'https://thirdqq.qlogo.cn/avatar/special/140')
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitBuddyList([{ buddyList: [{
      uid: 'special-avatar', uin: '472247053', nick: 'Be Amdish', remark: '', avatarUrl: '',
    }] }])

    const contacts = await bridge.getContacts()
    expect(contacts.users.find((user) => user.id === 'special-avatar')?.avatar).toMatchObject({
      locator: {
        avatarUrl: 'https://thirdqq.qlogo.cn/avatar/special/140',
        peerUid: 'special-avatar',
      },
    })
    expect(contacts.users.find((user) => user.id === 'special-avatar')?.avatar?.locator)
      .not.toHaveProperty('avatarUin')
    expect(f.forceDownloadAvatar).not.toHaveBeenCalled()
    expect(f.buddy.getAvatarUrl).toHaveBeenCalledWith(['special-avatar'], 2)
  })

  it('keeps qlogo as the zero-copy fallback when QQNT has no UID-scoped avatar URL', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    f.setAvatarPath('')
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitBuddyList([{ buddyList: [{
      uid: 'ordinary-avatar', uin: '123456789', nick: 'Ordinary', remark: '', avatarUrl: '',
    }] }])

    await expect(bridge.getUser('ordinary-avatar')).resolves.toMatchObject({
      avatar: { locator: { avatarUin: '123456789' } },
    })
    expect(f.forceDownloadAvatar).not.toHaveBeenCalled()
  })

  it('maps administrator promotion and demotion to QQ native member roles', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = bridge.getConversation('1058754719')

    await bridge.setMemberRole(conversation, 'member/opaque', 'administrator')
    await bridge.setMemberRole(conversation, 'member/opaque', 'member')

    expect(f.group.modifyMemberRole).toHaveBeenNthCalledWith(1, '1058754719', 'member/opaque', 3)
    expect(f.group.modifyMemberRole).toHaveBeenNthCalledWith(2, '1058754719', 'member/opaque', 2)
  })

  it('fails closed when QQ cannot mutate a member role', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const group = bridge.getConversation('1058754719')

    f.group.modifyMemberRole.mockResolvedValueOnce({ result: 120101005, errMsg: 'not owner' })
    await expect(bridge.setMemberRole(group, 'member', 'administrator'))
      .rejects.toThrow('modifyMemberRole: not owner (120101005)')

    const direct = { ...group, id: '1:member', kind: 'direct' as const, chatType: 1 as const }
    await expect(bridge.setMemberRole(direct, 'member', 'administrator'))
      .rejects.toThrow('member roles are only supported for group conversations')
    expect(f.group.modifyMemberRole).toHaveBeenCalledTimes(1)
  })

  it('exposes QQ native PTT transcripts and emits a voice-transcript event', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-voice-transcript-'))
    const wav = join(root, 'voice.wav')
    const silk = join(root, 'voice.silk')
    await execFileAsync('ffmpeg', ['-nostdin', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '0.04', wav])
    await encodePtt(wav, silk)
    const f = fixture()
    const record: MsgRecord = {
      ...f.message,
      msgId: 'voice-transcript-message',
      senderUid: 'peer', senderUin: '10001',
      elements: [{ elementType: 4, elementId: 'voice', pttElement: {
        duration: 1, fileName: 'voice.silk', filePath: silk,
        fileSize: String((await readFile(silk)).length), text: '你好，世界',
      } }],
    }
    f.msg.getLatestDbMsgs.mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [record] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: root })

    await expect(bridge.getHistory(bridge.getConversation('uid-1715311957'))).resolves.toMatchObject({
      messages: [{ parts: [{ type: 'media', media: { voice: true, transcript: '你好，世界' } }] }],
    })

    const events = bridge.subscribe()[Symbol.asyncIterator]()
    const eventRecord = { ...record, msgId: 'voice-transcript-event', msgSeq: 'seq2', sendType: 0 }
    f.emitReceived([eventRecord])
    await expect(events.next()).resolves.toMatchObject({ value: { type: 'message', message: { id: eventRecord.msgId } } })
    await expect(events.next()).resolves.toMatchObject({ value: {
      type: 'voice-transcript', messageId: eventRecord.msgId, transcript: '你好，世界',
    } })
    await rm(root, { recursive: true, force: true })
  })

  it('maps Telegram moderation actions to QQ mute, kick, and block APIs', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const group = bridge.getConversation('1058754719')

    await bridge.moderateMember(group, 'member', 'mute', 1_900_000_000)
    await bridge.moderateMember(group, 'member', 'unmute')
    await bridge.moderateMember(group, 'member', 'kick', 0, true)
    await bridge.setUserBlocked('123456789', true)
    await bridge.setUserBlocked('123456789', false)

    expect(f.group.setMemberShutUp).toHaveBeenNthCalledWith(1, '1058754719', [
      { uid: 'member', timeStamp: 1_900_000_000 },
    ])
    expect(f.group.setMemberShutUp).toHaveBeenNthCalledWith(2, '1058754719', [
      { uid: 'member', timeStamp: 0 },
    ])
    expect(f.group.kickMember).toHaveBeenCalledWith('1058754719', ['member'], true, '')
    expect(f.buddy.setBlock).toHaveBeenNthCalledWith(1, 123456789, true)
    expect(f.buddy.setBlock).toHaveBeenNthCalledWith(2, 123456789, false)
  })

  it('resolves numeric member and block ids through the user cache before native calls', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitBuddyList([{ buddyList: [{
      uid: 'uid-1715311957', uin: '1715311957', nick: 'Numbered Friend', remark: '', avatarUrl: '',
    }] }])
    const group = bridge.getConversation('1058754719')

    await bridge.moderateMember(group, '1715311957', 'mute')
    await bridge.setUserBlocked('uid-1715311957', true)

    expect(f.group.setMemberShutUp).toHaveBeenCalledWith('1058754719', [
      { uid: 'uid-1715311957', timeStamp: 0 },
    ])
    expect(f.buddy.setBlock).toHaveBeenCalledWith(1715311957, true)
    expect(f.uix.getUid).not.toHaveBeenCalled()
    expect(f.uix.getUin).not.toHaveBeenCalled()
  })

  it('falls back to UixConvertService when a numeric member id is not cached', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const group = bridge.getConversation('1058754719')

    await bridge.moderateMember(group, '1715311957', 'kick')

    expect(f.uix.getUid).toHaveBeenCalledWith(new Set(['1715311957']))
    expect(f.group.kickMember).toHaveBeenCalledWith('1058754719', ['uid-1715311957'], false, '')
  })

  it('resolves a direct conversation from a numeric QQ id via conversion', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const conversation = await bridge.resolveConversation(1, '1715311957')
    expect(conversation).toMatchObject({
      id: 'uid-1715311957', kind: 'direct', peerUid: 'uid-1715311957', peerUin: '1715311957',
    })
    expect(f.uix.getUid).toHaveBeenCalledWith(new Set(['1715311957']))
  })

  it('always supplies the fourth native kick argument, including the caller reason', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const group = bridge.getConversation('1058754719')

    await bridge.moderateMember(group, 'member', 'kick', 0, false, '长期未发言')
    await bridge.moderateMember(group, 'other', 'kick')

    // Native QQNT asserts exactly four arguments, so the reason must never be omitted.
    expect(f.group.kickMember).toHaveBeenNthCalledWith(1, '1058754719', ['member'], false, '长期未发言')
    expect(f.group.kickMember).toHaveBeenNthCalledWith(2, '1058754719', ['other'], false, '')
  })

  it('surfaces native kick failures from the request code and the per-member result', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const group = bridge.getConversation('1058754719')

    f.group.kickMember.mockResolvedValueOnce({ errCode: 0, errMsg: '', resultList: [{ uid: 'member', result: 2 }] })
    await expect(bridge.moderateMember(group, 'member', 'kick')).rejects.toThrow('kickMember: member was not removed (2)')

    f.group.kickMember.mockResolvedValueOnce({ errCode: 66, errMsg: 'busy', resultList: [] })
    await expect(bridge.moderateMember(group, 'member', 'kick')).rejects.toThrow('kickMember: busy (66)')

    f.group.kickMember.mockResolvedValueOnce({ errCode: 0, errMsg: '', resultList: [] })
    await expect(bridge.moderateMember(group, 'member', 'kick')).resolves.toBeUndefined()
  })

  it('still rejects the legacy kick result shape when a build reports it that way', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const group = bridge.getConversation('1058754719')

    f.group.kickMember.mockResolvedValueOnce({ result: 2, errMsg: 'no permission' } as never)
    await expect(bridge.moderateMember(group, 'member', 'kick')).rejects.toThrow('kickMember: no permission (2)')
  })

  it('读取群公告：等 onGroupBulletinChange 回调并把多段正文拼成整段文本', async () => {
    const f = fixture()
    f.group.getGroupBulletin.mockImplementationOnce(async (groupCode) => {
      queueMicrotask(() => f.emitGroupBulletin(groupCode, {
        lastModifyTime: 1_800_000_000,
        unreadNum: 2,
        feedsRecords: [{
          feedsId: 'feed-1',
          feedsType: 1,
          fromUid: 'owner-uid',
          createTime: 1_700_000_000,
          modifyTime: 1_700_000_001,
          feedsFlag: 0,
          feedsMsg: { feedsContents: [
            { contentType: 1, contentValue: '第一行' },
            { contentType: 1, contentValue: '第二行' },
            { contentType: 2, picUrl: 'https://cdn.example.com/notice.png' },
          ] },
        }],
      }))
      return { result: 0, errMsg: '' }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const bulletin = await bridge.listGroupBulletins('1058754719')

    expect(f.group.getGroupBulletin).toHaveBeenCalledWith('1058754719')
    expect(bulletin).toMatchObject({ groupCode: '1058754719', lastModifyTime: 1_800_000_000, unreadNum: 2 })
    expect(bulletin.feeds).toHaveLength(1)
    expect(bulletin.feeds[0]).toMatchObject({
      feedsId: 'feed-1',
      feedsType: 1,
      fromUid: 'owner-uid',
      createTime: 1_700_000_000,
      modifyTime: 1_700_000_001,
      feedsFlag: 0,
      text: '第一行\n第二行',
    })
    // 图片段没有正文，只带 picUrl
    expect(bulletin.feeds[0]?.contents).toEqual([
      { type: 1, text: '第一行', picUrl: undefined },
      { type: 1, text: '第二行', picUrl: undefined },
      { type: 2, text: undefined, picUrl: 'https://cdn.example.com/notice.png' },
    ])
  })

  it('群公告为空时返回空 feeds 列表', async () => {
    const f = fixture()
    f.group.getGroupBulletin.mockImplementationOnce(async (groupCode) => {
      queueMicrotask(() => f.emitGroupBulletin(groupCode, { feedsRecords: [] }))
      return { result: 0, errMsg: '' }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const bulletin = await bridge.listGroupBulletins('1058754719')

    expect(bulletin.groupCode).toBe('1058754719')
    expect(bulletin.feeds).toEqual([])
    expect(bulletin.lastModifyTime).toBeUndefined()
    expect(bulletin.unreadNum).toBeUndefined()
  })

  it('群公告回调 5 秒不来就超时，而且下一次读取还能重新等待', async () => {
    vi.useFakeTimers()
    try {
      const f = fixture()
      const bridge = new QQKernelBridge()
      vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

      let settled = false
      const timedOut = bridge.listGroupBulletins('1058754719').finally(() => { settled = true })
      const rejected = expect(timedOut).rejects.toThrow(
        'getGroupBulletin timed out waiting for onGroupBulletinChange',
      )
      await vi.advanceTimersByTimeAsync(4_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await rejected

      f.group.getGroupBulletin.mockImplementationOnce(async (groupCode) => {
        queueMicrotask(() => f.emitGroupBulletin(groupCode, { feedsRecords: [] }))
        return { result: 0, errMsg: '' }
      })
      await expect(bridge.listGroupBulletins('1058754719')).resolves.toMatchObject({ feeds: [] })
    } finally {
      vi.useRealTimers()
    }
  })

  it('读取群公告返回 result != 0 时抛错', async () => {
    const f = fixture()
    f.group.getGroupBulletin.mockResolvedValueOnce({ result: 120101005, errMsg: 'not owner' })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.listGroupBulletins('1058754719'))
      .rejects.toThrow('getGroupBulletin failed: not owner (120101005)')
  })

  it('发布群公告时带 qun.qq.com 的 pskey，pinned 缺省为 1', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await bridge.publishGroupBulletin('1058754719', '普通公告', { pinned: 0 })
    await bridge.publishGroupBulletin('1058754719', '置顶公告')

    expect(f.tipOff.getPskey).toHaveBeenCalledWith(['qun.qq.com'], true)
    expect(f.group.publishGroupBulletin).toHaveBeenNthCalledWith(
      1, '1058754719', 'qun-pskey', { text: '普通公告', pinned: 0 },
    )
    expect(f.group.publishGroupBulletin).toHaveBeenNthCalledWith(
      2, '1058754719', 'qun-pskey', { text: '置顶公告', pinned: 1 },
    )
  })

  it('取不到 qun.qq.com 的 pskey 时不调用发布接口', async () => {
    const f = fixture()
    f.tipOff.getPskey.mockResolvedValueOnce({ result: 0, errMsg: '', domainPskeyMap: new Map() })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.publishGroupBulletin('1058754719', '内容'))
      .rejects.toThrow('qun.qq.com pskey is missing in the response')
    expect(f.group.publishGroupBulletin).not.toHaveBeenCalled()
  })

  it('不传 feedsIds 时按列表结果逐个删除公告，pskey 只取一次', async () => {
    const f = fixture()
    f.group.getGroupBulletin.mockImplementationOnce(async (groupCode) => {
      queueMicrotask(() => f.emitGroupBulletin(groupCode, {
        feedsRecords: [{ feedsId: 'feed-1' }, { feedsId: 'feed-2' }],
      }))
      return { result: 0, errMsg: '' }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.deleteGroupBulletins('1058754719')).resolves.toEqual(['feed-1', 'feed-2'])

    expect(f.tipOff.getPskey).toHaveBeenCalledTimes(1)
    expect(f.group.deleteGroupBulletin.mock.calls).toEqual([
      ['1058754719', 'qun-pskey', 'feed-1'],
      ['1058754719', 'qun-pskey', 'feed-2'],
    ])
  })

  it('单个公告删除失败时抛错并指出失败的 feedsId', async () => {
    const f = fixture()
    f.group.deleteGroupBulletin.mockImplementation(async (_groupCode, _psKey, feedsId) =>
      feedsId === 'feed-2' ? { result: 120101005, errMsg: 'not owner' } : { result: 0, errMsg: '' })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.deleteGroupBulletins('1058754719', ['feed-1', 'feed-2']))
      .rejects.toThrow('deleteGroupBulletin failed for feed-2: not owner (120101005)')
    expect(f.group.deleteGroupBulletin.mock.calls.map((call) => call[2])).toEqual(['feed-1', 'feed-2'])
  })

  it('没有要删的公告时直接返回空数组且不取 pskey', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.deleteGroupBulletins('1058754719', [])).resolves.toEqual([])

    expect(f.group.getGroupBulletin).not.toHaveBeenCalled()
    expect(f.tipOff.getPskey).not.toHaveBeenCalled()
    expect(f.group.deleteGroupBulletin).not.toHaveBeenCalled()
  })

  it('从 onGroupDetailInfoChange 回调取加群方式和入群问题', async () => {
    const f = fixture()
    f.group.getGroupDetailInfo.mockImplementationOnce(async (groupCode) => {
      queueMicrotask(() => f.emitGroupDetailPayload({
        groupDetail: {
          groupCode, groupName: '公告测试群', groupOption: 4,
          groupQuestion: '入群暗号是什么？', groupAnswer: '暗号',
        },
      }))
      return { result: 0, errMsg: '' }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getGroupJoinOption('1058754719')).resolves.toEqual({
      addOption: 4, question: '入群暗号是什么？', answer: '暗号',
    })
    // source=5 表示按加群方式取群资料
    expect(f.group.getGroupDetailInfo).toHaveBeenCalledWith('1058754719', 5)
  })

  it('群资料回调缺入群问题时回落成空字符串', async () => {
    const f = fixture()
    f.group.getGroupDetailInfo.mockImplementationOnce(async (groupCode) => {
      queueMicrotask(() => f.emitGroupDetailPayload({ groupCode, groupName: '公告测试群', addOption: 2 }))
      return { result: 0, errMsg: '' }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.getGroupJoinOption('1058754719')).resolves.toEqual({
      addOption: 2, question: '', answer: '',
    })
  })

  it('群资料回调 5 秒不来就超时', async () => {
    vi.useFakeTimers()
    try {
      const f = fixture()
      const bridge = new QQKernelBridge()
      vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

      const option = bridge.getGroupJoinOption('1058754719')
      const rejected = expect(option).rejects.toThrow(
        'getGroupDetailInfo timed out waiting for onGroupDetailInfoChange',
      )
      await vi.advanceTimersByTimeAsync(5_000)
      await rejected
    } finally {
      vi.useRealTimers()
    }
  })

  it('设置「回答问题后管理员审批」时置问题过滤位并把答案留空', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await bridge.setGroupJoinOption('1058754719', {
      addOption: 5, question: '入群暗号是什么？', answer: '不该写入',
    })

    expect(f.group.modifyGroupDetailInfoV2).toHaveBeenCalledOnce()
    const call = f.group.modifyGroupDetailInfoV2.mock.calls[0]
    expect(call?.[1]).toBe(0)
    const request = call?.[0] as {
      groupCode: string
      filter: Record<string, unknown>
      modifyInfo: Record<string, unknown>
    }
    expect(request.groupCode).toBe('1058754719')
    expect(request.filter).toMatchObject({ addOption: 1, groupQuestion: 1, groupAnswer: 0 })
    expect(request.modifyInfo).toMatchObject({
      addOption: 5, groupQuestion: '入群暗号是什么？', groupAnswer: '',
    })
    // 其它字段保持建请求时的默认值，没有被顺手置位
    expect(request.filter.groupName).toBe(0)
    expect(request.filter.groupGeoInfo).toEqual({
      ownerUid: 0, setTime: 0, cityId: 0, longitude: 0, latitude: 0, geoContent: 0, poiId: 0,
    })
    expect(request.modifyInfo.tagRecord).toEqual([])
  })

  it('设置「任何人可进」时不碰入群问题字段', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await bridge.setGroupJoinOption('1058754719', { addOption: 1, question: '忽略', answer: '忽略' })

    const request = f.group.modifyGroupDetailInfoV2.mock.calls[0]?.[0] as {
      filter: Record<string, unknown>
      modifyInfo: Record<string, unknown>
    }
    expect(request.filter).toMatchObject({ addOption: 1, groupQuestion: 0, groupAnswer: 0 })
    expect(request.modifyInfo).toMatchObject({ addOption: 1, groupQuestion: '', groupAnswer: '' })
  })

  it('修改加群方式失败时抛错', async () => {
    const f = fixture()
    f.group.modifyGroupDetailInfoV2.mockResolvedValueOnce({ result: 120101005, errMsg: 'not owner' })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await expect(bridge.setGroupJoinOption('1058754719', { addOption: 2 }))
      .rejects.toThrow('modifyGroupDetailInfoV2 failed: not owner (120101005)')
  })

  it('内核缺少公告或群资料方法时报错而不是静默成功', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const service = f.group as unknown as Record<string, unknown>
    const saved = {
      getGroupBulletin: service.getGroupBulletin,
      publishGroupBulletin: service.publishGroupBulletin,
      deleteGroupBulletin: service.deleteGroupBulletin,
      modifyGroupDetailInfoV2: service.modifyGroupDetailInfoV2,
    }
    Object.assign(service, {
      getGroupBulletin: undefined,
      publishGroupBulletin: undefined,
      deleteGroupBulletin: undefined,
      modifyGroupDetailInfoV2: undefined,
    })
    try {
      await expect(bridge.listGroupBulletins('1058754719')).rejects.toThrow('getGroupBulletin is unavailable')
      await expect(bridge.publishGroupBulletin('1058754719', '内容'))
        .rejects.toThrow('publishGroupBulletin is unavailable')
      await expect(bridge.deleteGroupBulletins('1058754719', ['feed-1']))
        .rejects.toThrow('deleteGroupBulletin is unavailable')
      await expect(bridge.setGroupJoinOption('1058754719', { addOption: 1 }))
        .rejects.toThrow('modifyGroupDetailInfoV2 is unavailable')
    } finally {
      Object.assign(service, saved)
    }
  })

  it('keeps native member cursors opaque and reports the group profile total on every page', async () => {
    const f = fixture()
    f.group.getNextMemberList
      .mockResolvedValueOnce({
        errCode: 0, errMsg: '', result: {
          ids: [{ uid: 'member-a', index: 1 }, { uid: 'member-b', index: 2 }],
          infos: new Map([
            ['member-a', {
              uid: 'member-a', uin: '1', nick: 'A', remark: '', cardName: '', role: 2, avatarPath: '',
            }],
            ['member-b', {
              uid: 'member-b', uin: '2', nick: 'B', remark: '', cardName: '', role: 2, avatarPath: '',
            }],
          ]),
          finish: false,
        },
      })
      .mockResolvedValueOnce({
        errCode: 0, errMsg: '', result: {
          ids: [{ uid: 'member-c', index: 3 }],
          infos: new Map([['member-c', {
            uid: 'member-c', uin: '3', nick: 'C', remark: '', cardName: '', role: 3, avatarPath: '',
          }]]),
          finish: true,
        },
      })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.resolveConversation(2, '1058754719')
    f.emitGroupList([{
      groupCode: '1058754719', groupName: 'Bridge Test Group', memberCount: 3, memberRole: 4,
    }])
    expect(bridge.getConversation('1058754719')).toMatchObject({
      participantCount: 3, selfRole: 'owner',
    })

    const first = await bridge.getMembers(bridge.getConversation('1058754719'), undefined, 2)
    const second = await bridge.getMembers(bridge.getConversation('1058754719'), first.nextCursor, 2)
    expect(first).toMatchObject({ total: 3, members: [{ user: { id: 'member-a' } }, { user: { id: 'member-b' } }] })
    expect(second).toMatchObject({
      total: 3, members: [{ user: { id: 'member-c' }, role: 'administrator' }],
    })
    expect(second.nextCursor).toBeUndefined()
    expect(f.group.getNextMemberList).toHaveBeenNthCalledWith(1, 'scene', { uid: '', index: 0 }, 30)
    expect(f.group.getNextMemberList).toHaveBeenNthCalledWith(
      2, 'scene', { uid: 'member-b', index: 2 }, 30,
    )
    expect(f.group.createMemberListScene).toHaveBeenCalledTimes(1)
    expect(f.group.destroyMemberListScene).toHaveBeenCalledTimes(1)
    expect(f.group.destroyMemberListScene).toHaveBeenCalledWith('scene')
  })

  it('exposes the QQ robot flag on group member pages', async () => {
    const f = fixture()
    f.group.getNextMemberList.mockResolvedValueOnce({
      errCode: 0, errMsg: '', result: {
        ids: [{ uid: 'robot', index: 1 }, { uid: 'human', index: 2 }],
        infos: new Map([
          ['robot', { uid: 'robot', uin: '5', nick: 'Bot', remark: '', cardName: '', role: 2, avatarPath: '', isRobot: true }],
          ['human', { uid: 'human', uin: '6', nick: 'Human', remark: '', cardName: '', role: 2, avatarPath: '', isRobot: false }],
        ]),
        finish: true,
      },
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.resolveConversation(2, '1058754719')

    const page = await bridge.getMembers(bridge.getConversation('1058754719'))
    expect(page.members[0]?.user).toMatchObject({ id: 'robot', bot: true })
    expect(page.members[1]?.user.bot).toBeUndefined()
    await expect(bridge.getUser('robot')).resolves.toMatchObject({ bot: true })
  })

  it('terminates a member chain when QQ returns a non-advancing page', async () => {
    const f = fixture()
    const repeated = {
      errCode: 0, errMsg: '', result: {
        ids: [{ uid: 'member-a', index: 1 }, { uid: 'member-b', index: 2 }],
        infos: new Map([
          ['member-a', {
            uid: 'member-a', uin: '1', nick: 'A', remark: '', cardName: '', role: 2, avatarPath: '',
          }],
          ['member-b', {
            uid: 'member-b', uin: '2', nick: 'B', remark: '', cardName: '', role: 2, avatarPath: '',
          }],
        ]),
        finish: false,
      },
    }
    f.group.getNextMemberList.mockResolvedValue(repeated)
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const first = await bridge.getMembers(bridge.getConversation('1058754719'), undefined, 2)
    const repeatedPage = await bridge.getMembers(
      bridge.getConversation('1058754719'), first.nextCursor, 2,
    )

    expect(first.nextCursor).toEqual(expect.any(String))
    expect(repeatedPage.nextCursor).toBeUndefined()
    expect(f.group.createMemberListScene).toHaveBeenCalledTimes(1)
    expect(f.group.destroyMemberListScene).toHaveBeenCalledTimes(1)
  })

  it('uses the member-list listener when a cold native request returns an empty snapshot', async () => {
    const f = fixture()
    f.group.getNextMemberList.mockResolvedValueOnce({
      errCode: 0, errMsg: '', result: { ids: [], infos: new Map(), finish: true },
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.resolveConversation(2, '1058754719')
    f.emitGroupList([{
      groupCode: '1058754719', groupName: 'Bridge Test Group', memberCount: 2, memberRole: 4,
    }])
    const page = bridge.getMembers(bridge.getConversation('1058754719'), undefined, 1)
    f.emitMemberList({
      sceneId: 'scene',
      ids: [{ uid: 'member-a', index: 1 }, { uid: 'member-b', index: 2 }],
      infos: new Map([
        ['member-a', {
          uid: 'member-a', uin: '1', nick: 'A', remark: '', cardName: '', role: 2, avatarPath: '',
        }],
        ['member-b', {
          uid: 'member-b', uin: '2', nick: 'B', remark: '', cardName: '', role: 2, avatarPath: '',
        }],
      ]),
      hasNext: false,
    })
    await expect(page).resolves.toMatchObject({
      total: 2,
      members: [{ user: { id: 'member-a' } }],
      nextCursor: expect.any(String),
    })
  })

  it('merges member details emitted asynchronously when native IDs lack infos', async () => {
    const f = fixture()
    f.group.getNextMemberList.mockResolvedValueOnce({
      errCode: 0, errMsg: '', result: {
        ids: [{ uid: 'member-a', index: 1 }, { uid: 'member-b', index: 2 }],
        infos: new Map([['member-a', {
          uid: 'member-a', uin: '1', nick: 'A', remark: '', cardName: '', role: 2, avatarPath: '',
        }]]),
        finish: false,
      },
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.resolveConversation(2, '1058754719')
    f.emitGroupList([{
      groupCode: '1058754719', groupName: 'Bridge Test Group', memberCount: 2, memberRole: 4,
    }])

    const page = bridge.getMembers(bridge.getConversation('1058754719'), undefined, 2)
    queueMicrotask(() => f.emitMemberList({
      sceneId: 'scene',
      ids: [{ uid: 'member-a', index: 1 }, { uid: 'member-b', index: 2 }],
      infos: new Map([['member-b', {
        uid: 'member-b', uin: '2', nick: 'B', remark: '', cardName: '', role: 2, avatarPath: '',
      }]]),
      hasNext: false,
    }))

    await expect(page).resolves.toMatchObject({
      total: 2,
      members: [{ user: { id: 'member-a' } }, { user: { id: 'member-b' } }],
      nextCursor: undefined,
    })
  })

  it('publishes a first-seen info update as a message even with an empty reaction list', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitMessages([{ ...f.message, msgId: 'first-info', sendType: 0, senderUid: 'friend', emojiLikesList: [] }])

    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message', message: { id: 'first-info' } },
    })
  })

  it('publishes first-seen reaction info with only the inline actor preview', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const events = bridge.subscribe()[Symbol.asyncIterator]()
    f.msg.getMsgEmojiLikesList.mockResolvedValue({
      result: 0, errMsg: '', cookie: 'next', isFirstPage: true, isLastPage: false,
      emojiLikesList: [
        { tinyId: 'actor-a', nickName: 'Alice', headUrl: 'https://example.com/a.jpg' },
        { tinyId: 'actor-b', nickName: 'Bob', headUrl: '' },
        { tinyId: 'actor-c', nickName: 'Carol', headUrl: '' },
      ],
    })

    f.emitMessages([{
      ...f.message,
      chatType: 2,
      peerUid: '1058754719',
      peerUin: '1058754719',
      emojiLikesList: [{ emojiType: '2', emojiId: '128522', likesCnt: '5', isClicked: false }],
    }])

    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message', message: { id: f.message.msgId } },
    })
    await expect(events.next()).resolves.toMatchObject({
      value: {
        type: 'message-reactions',
        target: { messageId: f.message.msgId },
        context: {
          reactions: [{
            key: '2:128522',
            count: 5,
            recentActors: [
              { userId: 'actor-a' }, { userId: 'actor-b' }, { userId: 'actor-c' },
            ],
          }],
        },
      },
    })
    expect(f.msg.getMsgEmojiLikesList).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: '1058754719' }), 'seq1', '128522', '2', '', false, 3,
    )
  })

  it('applies pushed group reactions to a cached message without polling or gray tips', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = bridge.getConversation('1058754719')
    const target = {
      ...f.message,
      msgId: 'pushed-reaction-target', msgSeq: '799177', chatType: 2 as const,
      peerUid: '1058754719', peerUin: '1058754719', sendType: 0,
      senderUid: 'member-a', senderUin: '42', emojiLikesList: [],
    }
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [target] })
    await bridge.getHistory(conversation)
    f.msg.getMsgsByMsgId.mockClear()
    f.msg.getMsgsBySeqAndCount.mockClear()
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitS2C(groupReactionPushBytes({ operatorUid: 'actor-a', currentCount: 1 }))
    await expect(events.next()).resolves.toMatchObject({ value: {
      type: 'message-reactions',
      eventId: expect.stringMatching(/^reaction-push:pushed-reaction-target:/),
      target: { messageId: 'pushed-reaction-target' },
      context: {
        reactions: [{ key: '2:10068', count: 1, recentActors: [{ userId: 'actor-a' }] }],
      },
    } })

    f.emitS2C(groupReactionPushBytes({ operatorUid: 'actor-b', currentCount: 2 }))
    await expect(events.next()).resolves.toMatchObject({ value: {
      type: 'message-reactions',
      context: { reactions: [{
        key: '2:10068', count: 2,
        recentActors: [{ userId: 'actor-b' }, { userId: 'actor-a' }],
      }] },
    } })

    f.emitS2C(groupReactionPushBytes({ operatorUid: 'actor-a', currentCount: 1, operation: 2 }))
    await expect(events.next()).resolves.toMatchObject({ value: {
      type: 'message-reactions',
      context: { reactions: [{ count: 1, recentActors: [{ userId: 'actor-b' }] }] },
    } })

    f.emitS2C(groupReactionPushBytes({ operatorUid: 'actor-b', currentCount: 0, operation: 2 }))
    await expect(events.next()).resolves.toMatchObject({ value: {
      type: 'message-reactions', context: { reactions: [], maxSelected: 20 },
    } })
    expect(f.msg.getMsgsByMsgId).not.toHaveBeenCalled()
    expect(f.msg.getMsgsBySeqAndCount).not.toHaveBeenCalled()
  })

  it('preserves other reaction kinds and updates the selected state from self pushes', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = bridge.getConversation('1058754719')
    const target = {
      ...f.message,
      msgId: 'self-pushed-reaction-target', msgSeq: '799177', chatType: 2 as const,
      peerUid: '1058754719', peerUin: '1058754719', emojiLikesList: [
        { emojiType: '1', emojiId: '424', likesCnt: '2', isClicked: false },
      ],
    }
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [target] })
    await bridge.getHistory(conversation)
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitS2C(groupReactionPushBytes({ operatorUid: 'self', currentCount: 1 }))
    await expect(events.next()).resolves.toMatchObject({ value: {
      type: 'message-reactions',
      context: { reactions: [
        { key: '1:424', count: 2 },
        { key: '2:10068', count: 1, selected: true, recentActors: [{ userId: 'self' }] },
      ] },
    } })

    f.emitS2C(groupReactionPushBytes({ operatorUid: 'self', currentCount: 0, operation: 2 }))
    await expect(events.next()).resolves.toMatchObject({ value: {
      type: 'message-reactions',
      context: { reactions: [{ key: '1:424', count: 2 }] },
    } })
  })

  it('hydrates the complete small actor preview after a native reaction push', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = bridge.getConversation('1058754719')
    const target = {
      ...f.message,
      msgId: 'hydrated-pushed-reaction', msgSeq: '799177', chatType: 2 as const,
      peerUid: '1058754719', peerUin: '1058754719', sendType: 0,
      senderUid: 'member-a', senderUin: '42', emojiLikesList: [],
    }
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [target] })
    f.msg.getMsgEmojiLikesList.mockResolvedValue({
      result: 0, errMsg: '', cookie: '', isLastPage: true, isFirstPage: true,
      emojiLikesList: [
        { tinyId: 'actor-a', nickName: 'A', headUrl: '' },
        { tinyId: 'actor-b', nickName: 'B', headUrl: '' },
      ],
    })
    await bridge.getHistory(conversation)
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitS2C(groupReactionPushBytes({ currentCount: 2 }))
    await expect(events.next()).resolves.toMatchObject({ value: {
      type: 'message-reactions',
      context: { reactions: [{ recentActors: [{ userId: 'actor-a' }, { userId: 'actor-b' }] }] },
    } })
    expect(f.msg.getMsgEmojiLikesList).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: '1058754719' }), '799177', '10068', '2', '', false, 3,
    )
  })

  it('resolves an uncached reaction-push target by its group sequence', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const target = {
      ...f.message,
      msgId: 'cold-pushed-reaction-target', msgSeq: '799178', chatType: 2 as const,
      peerUid: '1058754719', peerUin: '1058754719', sendType: 0,
      senderUid: 'member-a', senderUin: '42', emojiLikesList: [],
    }
    f.msg.getMsgsBySeqAndCount.mockResolvedValue({ result: 0, errMsg: '', msgList: [target] })
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitS2C(groupReactionPushBytes({
      messageSequence: 799_178n, code: '424', operatorUid: 'actor-a', currentCount: 1,
    }))

    await expect(events.next()).resolves.toMatchObject({ value: {
      type: 'message-reactions',
      target: { messageId: 'cold-pushed-reaction-target' },
      context: { reactions: [{ key: '1:424', count: 1, recentActors: [{ userId: 'actor-a' }] }] },
    } })
    expect(f.msg.getMsgsBySeqAndCount.mock.calls).toEqual([
      [expect.objectContaining({ peerUid: '1058754719' }), '799178', 4, true, true],
      [expect.objectContaining({ peerUid: '1058754719' }), '799178', 4, false, true],
    ])
  })

  it('retracts an optimistic outgoing event when QQ later rejects it', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitSent({ ...f.message, msgId: 'eventually-failed', sendStatus: 1 })
    f.emitMessages([{ ...f.message, msgId: 'eventually-failed', sendStatus: 0 }])

    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message', message: { id: 'eventually-failed' } },
    })
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message-delete', messageIds: ['eventually-failed'] },
    })
  })

  it('publishes an edit when QQ replaces an optimistic group sequence with the final value', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const events = bridge.subscribe()[Symbol.asyncIterator]()
    const optimistic = {
      ...f.message, msgId: 'finalized-sequence', msgSeq: '463083', chatType: 2,
      peerUid: '1058754719', peerUin: '1058754719', sendStatus: 1,
    }
    const confirmed = { ...optimistic, msgSeq: '463084', sendStatus: 2 }

    await f.emitSent(optimistic)
    await f.emitMessages([confirmed])

    await expect(events.next()).resolves.toMatchObject({
      value: {
        type: 'message',
        message: { id: 'finalized-sequence', msgSeq: '463083', telegramMessageId: 463083 },
      },
    })
    await expect(events.next()).resolves.toMatchObject({
      value: {
        type: 'message-edit',
        eventId: expect.stringMatching(/^message-info:finalized-sequence:/),
        message: { id: 'finalized-sequence', msgSeq: '463084', telegramMessageId: 463084 },
      },
    })
  })

  it('rechecks an unresolved group-avatar placeholder instead of caching the miss forever', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.setAvatarPath('')
    bridge.getConversation('1058754719')
    const first = await bridge.getDialogs()
    expect(first.conversations.find((item) => item.id === '1058754719')?.avatar?.locator.filePath).toBeUndefined()

    const resolvedPath = process.platform === 'win32' ? process.execPath : '/dev/null'
    f.setAvatarPath(resolvedPath)
    const second = await bridge.getDialogs()
    expect(second.conversations.find((item) => item.id === '1058754719')?.avatar?.locator.filePath).toBe(resolvedPath)
  })

  it('hydrates a missing group self role before returning an existing conversation', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    bridge.getConversation('1058754719')
    f.group.getGroupDetailInfo.mockImplementationOnce(async (groupCode) => {
      queueMicrotask(() => f.emitGroupDetail({
        groupCode, groupName: 'Bridge Test Group', memberRole: 4,
      }))
      return { result: 0, errMsg: '' }
    })

    await expect(bridge.resolveConversation(2, '1058754719')).resolves.toMatchObject({
      selfRole: 'owner', title: 'Bridge Test Group',
    })
    expect(f.group.getGroupDetailInfo).toHaveBeenCalledWith('1058754719', 5)
  })

  it('writes multiple reactions sequentially and emits updates for history messages', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = await bridge.resolveConversation(2, '1058754719')
    const groupMessage = {
      ...f.message,
      chatType: 2 as const,
      peerUid: '1058754719',
      peerUin: '1058754719',
    }
    f.msg.getMsgsByMsgId.mockResolvedValue({ result: 0, errMsg: '', msgList: [groupMessage] })
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [groupMessage] })
    await bridge.getHistory(conversation)
    await expect(bridge.setMessageReactions(conversation, 'm1', ['2:128522', '1:14']))
      .resolves.toMatchObject({ reactions: [
        { key: '2:128522', selected: true },
        { key: '1:14', selected: true },
      ] })
    expect(f.msg.setMsgEmojiLikes.mock.calls).toEqual([
      [expect.objectContaining({ peerUid: '1058754719' }), 'seq1', '128522', '2', true],
      [expect.objectContaining({ peerUid: '1058754719' }), 'seq1', '14', '1', true],
    ])

    const events = bridge.subscribe()[Symbol.asyncIterator]()
    f.emitMessages([{
      ...groupMessage,
      emojiLikesList: [{ emojiType: '2', emojiId: '128522', likesCnt: '3', isClicked: true }],
    }])
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message-reactions', context: { reactions: [{ key: '2:128522', count: 3 }] } },
    })
    const state = await bridge.getMessageReactions(conversation, 'm1')
    expect(state).not.toHaveProperty('available')
  })

  it('loads and exposes the users behind each reaction', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = await bridge.resolveConversation(2, '1058754719')
    const groupMessage = {
      ...f.message,
      chatType: 2 as const,
      peerUid: '1058754719',
      peerUin: '1058754719',
      emojiLikesList: [{ emojiType: '2', emojiId: '128522', likesCnt: '3', isClicked: false }],
    }
    f.msg.getMsgsByMsgId.mockResolvedValue({ result: 0, errMsg: '', msgList: [groupMessage] })
    f.msg.getMsgEmojiLikesList
      .mockResolvedValueOnce({
        result: 0, errMsg: '', cookie: 'next', isFirstPage: true, isLastPage: false,
        emojiLikesList: [
          { tinyId: 'actor-a', nickName: 'Alice', headUrl: 'https://example.com/a.jpg' },
          { tinyId: 'actor-b', nickName: 'Bob', headUrl: '' },
        ],
      })
      .mockResolvedValueOnce({
        result: 0, errMsg: '', cookie: 'done', isFirstPage: false, isLastPage: true,
        emojiLikesList: [
          { tinyId: 'actor-b', nickName: 'Bob', headUrl: '' },
          { tinyId: 'actor-c', nickName: 'Carol', headUrl: '' },
        ],
      })

    await expect(bridge.getMessageReactions(conversation, 'm1')).resolves.toMatchObject({
      reactions: [{
        key: '2:128522', count: 3,
        recentActors: [{ userId: 'actor-a' }, { userId: 'actor-b' }, { userId: 'actor-c' }],
      }],
    })
    expect(f.msg.getMsgEmojiLikesList.mock.calls).toEqual([
      [expect.objectContaining({ peerUid: '1058754719' }), 'seq1', '128522', '2', '', false, 10],
      [expect.objectContaining({ peerUid: '1058754719' }), 'seq1', '128522', '2', 'next', false, 10],
    ])
    await expect(bridge.getUser('actor-a')).resolves.toMatchObject({
      id: 'actor-a', name: 'Alice', avatarUrl: 'https://example.com/a.jpg',
    })
  })

  it('hydrates a missing group-message nickname within the bounded member lookup window', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.group.getMemberInfo!.mockImplementation(async (groupCode, uids) => {
      setTimeout(() => f.emitMemberInfo(groupCode, new Map([[uids[0]!, {
        uid: uids[0]!, uin: '42', nick: 'Personal Name', remark: '', cardName: 'Group Alias', role: 2, avatarPath: '',
      }]])), 20)
      return { result: 0, errMsg: '' }
    })
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitReceived([{
      ...f.message,
      msgId: 'group-missing-nickname', chatType: 2, sendType: 0,
      senderUid: 'member', senderUin: '42', peerUid: '1058754719', peerUin: '1058754719',
      peerName: '', sendNickName: '', sendRemarkName: '', sendMemberName: 'Group Alias',
    }])

    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message', message: { sender: { name: 'Personal Name', alias: 'Group Alias' } } },
    })
    expect(f.group.getMemberInfo).toHaveBeenCalledWith('1058754719', ['member'], false)
  })

  it('flags robot senders from QQ member snapshots', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.group.getMemberInfo!.mockImplementation(async (groupCode, uids) => {
      setTimeout(() => f.emitMemberInfo(groupCode, new Map([[uids[0]!, {
        uid: uids[0]!, uin: '42', nick: 'Helper', remark: '', cardName: '', role: 2, avatarPath: '', isRobot: true,
      }]])), 5)
      return { result: 0, errMsg: '' }
    })
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitReceived([{
      ...f.message,
      msgId: 'group-robot', chatType: 2, sendType: 0,
      senderUid: 'robot-member', senderUin: '42', peerUid: '1058754719', peerUin: '1058754719',
      peerName: '', sendNickName: '', sendRemarkName: '', sendMemberName: '',
    }])

    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message', message: { sender: { id: 'robot-member', name: 'Helper', bot: true } } },
    })
    await expect(bridge.getUser('robot-member')).resolves.toMatchObject({ id: 'robot-member', bot: true })
  })

  it('does not flag ordinary group members as robots', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitReceived([{
      ...f.message,
      msgId: 'group-human', chatType: 2, sendType: 0,
      senderUid: 'member', senderUin: '42', peerUid: '1058754719', peerUin: '1058754719',
      peerName: '', sendNickName: 'Human', sendRemarkName: '', sendMemberName: '',
    }])

    const event = await events.next()
    expect(event.value).toMatchObject({ type: 'message', message: { sender: { id: 'member' } } })
    expect((event.value as { message: { sender?: { bot?: true } } }).message.sender?.bot).toBeUndefined()
  })

  it('flags members inside robot UIN ranges loaded from the QQ robot service', async () => {
    const f = fixture()
    f.robot.getRobotUinRange.mockResolvedValue({
      response: { robotUinRanges: [{ minUin: '3889000000', maxUin: '3889999999' }, { minUin: 'bad' }] },
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await vi.waitFor(() => expect(f.robot.getRobotUinRange).toHaveBeenCalledWith({
      justFetchMsgConfig: '1', type: 1, version: 0, aioKeywordVersion: 0,
    }))
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    await vi.waitFor(async () => {
      f.emitReceived([{
        ...f.message,
        msgId: `range-${Date.now()}`, chatType: 2, sendType: 0,
        senderUid: 'range-robot', senderUin: '3889123456', peerUid: '1058754719', peerUin: '1058754719',
        peerName: '', sendNickName: 'Range Bot', sendRemarkName: '', sendMemberName: '',
      }])
      await expect(events.next()).resolves.toMatchObject({
        value: { type: 'message', message: { sender: { id: 'range-robot', bot: true } } },
      })
    })
  })

  it('flags a sender that attaches a QQ bot inline keyboard', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitReceived([{
      ...f.message,
      msgId: 'keyboard-bot', chatType: 2, sendType: 0,
      senderUid: 'keyboard-robot', senderUin: '77', peerUid: '1058754719', peerUin: '1058754719',
      peerName: '', sendNickName: 'Keyboard Bot', sendRemarkName: '', sendMemberName: '',
      elements: [{ elementType: 14, elementId: 'keyboard', inlineKeyboardElement: {
        botAppid: '1024', rows: [{ buttons: [{
          id: 'ok', label: 'OK', visitedLabel: 'OK', style: 1, type: 1, clickLimit: 0, unsupportTips: '',
          data: 'ok', atBotShowChannelList: false, permissionType: 2, specifyRoleIds: [], specifyTinyids: [],
        }] }],
      } }],
    }])

    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message', message: { sender: { id: 'keyboard-robot', bot: true } } },
    })
  })

  it('does not wait beyond the bounded member lookup timeout when QQ gives no member callback', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.group.getMemberInfo!.mockImplementation(async () => new Promise(() => {}))
    const events = bridge.subscribe()[Symbol.asyncIterator]()
    const started = Date.now()

    f.emitReceived([{
      ...f.message,
      msgId: 'group-member-timeout', chatType: 2, sendType: 0,
      senderUid: 'member-timeout', senderUin: '43', peerUid: '1058754719', peerUin: '1058754719',
      peerName: '', sendNickName: '', sendRemarkName: '', sendMemberName: 'Timeout Alias',
    }])

    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'message', message: { sender: { name: '43', alias: 'Timeout Alias' } } },
    })
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('hydrates small reaction actor previews in history responses', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = await bridge.resolveConversation(2, '1058754719')
    const groupMessage = {
      ...f.message,
      chatType: 2 as const,
      peerUid: '1058754719',
      peerUin: '1058754719',
      emojiLikesList: [{ emojiType: '2', emojiId: '128522', likesCnt: '2', isClicked: false }],
    }
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [groupMessage] })
    f.msg.getMsgEmojiLikesList.mockResolvedValue({
      result: 0, errMsg: '', cookie: '', isFirstPage: true, isLastPage: true,
      emojiLikesList: [
        { tinyId: 'actor-a', nickName: 'Alice', headUrl: '' },
        { tinyId: 'actor-b', nickName: 'Bob', headUrl: '' },
      ],
    })

    await expect(bridge.getHistory(conversation)).resolves.toMatchObject({
      messages: [{ reactionContext: { reactions: [{ key: '2:128522', count: 2, recentActors: [
        { userId: 'actor-a' }, { userId: 'actor-b' },
      ] }] } }],
    })
    expect(f.msg.getMsgEmojiLikesList).toHaveBeenCalledOnce()
  })

  it('falls back to the persisted group sequence when QQNT no longer resolves a message id', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = await bridge.resolveConversation(2, '1058754719')
    const groupMessage = {
      ...f.message,
      msgId: 'current-id',
      msgSeq: '411715',
      chatType: 2 as const,
      peerUid: '1058754719',
      peerUin: '1058754719',
      emojiLikesList: [{ emojiType: '2', emojiId: '128522', likesCnt: '4', isClicked: false }],
    }
    f.msg.getMsgsByMsgId.mockResolvedValue({ result: 0, errMsg: '', msgList: [] })
    f.msg.getMsgsBySeqAndCount.mockResolvedValue({ result: 0, errMsg: '', msgList: [groupMessage] })
    f.msg.getMsgEmojiLikesList.mockResolvedValue({
      result: 0, errMsg: '', cookie: 'more', isFirstPage: true, isLastPage: false,
      emojiLikesList: [
        { tinyId: 'actor-a', nickName: 'Alice', headUrl: '' },
        { tinyId: 'actor-b', nickName: 'Bob', headUrl: '' },
        { tinyId: 'actor-c', nickName: 'Carol', headUrl: '' },
        { tinyId: 'actor-d', nickName: 'Dave', headUrl: '' },
      ],
    })

    await expect(bridge.getMessageReactions(conversation, 'stale-id', '411715'))
      .resolves.toMatchObject({
        reactions: [{
          key: '2:128522', count: 4,
          recentActors: [
            { userId: 'actor-a' }, { userId: 'actor-b' }, { userId: 'actor-c' },
            { userId: 'actor-d' },
          ],
        }],
      })
    expect(f.msg.getMsgsBySeqAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: '1058754719' }), '411715', 1, true, true,
    )
    expect(f.msg.getMsgEmojiLikesList).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: '1058754719' }), '411715', '128522', '2', '', false, 10,
    )
  })

  it('continues reaction actor pages from the opaque Telegram offset', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = await bridge.resolveConversation(2, '1058754719')
    const groupMessage = {
      ...f.message,
      chatType: 2 as const,
      peerUid: '1058754719',
      peerUin: '1058754719',
      emojiLikesList: [{ emojiType: '2', emojiId: '128522', likesCnt: '5', isClicked: false }],
    }
    f.msg.getMsgsByMsgId.mockResolvedValue({ result: 0, errMsg: '', msgList: [groupMessage] })
    f.msg.getMsgEmojiLikesList
      .mockResolvedValueOnce({
        result: 0, errMsg: '', cookie: 'next', isFirstPage: true, isLastPage: false,
        emojiLikesList: [
          { tinyId: 'actor-a', nickName: 'Alice', headUrl: '' },
          { tinyId: 'actor-b', nickName: 'Bob', headUrl: '' },
        ],
      })
      .mockResolvedValueOnce({
        result: 0, errMsg: '', cookie: 'done', isFirstPage: false, isLastPage: true,
        emojiLikesList: [
          { tinyId: 'actor-c', nickName: 'Carol', headUrl: '' },
          { tinyId: 'actor-d', nickName: 'Dave', headUrl: '' },
          { tinyId: 'actor-e', nickName: 'Eve', headUrl: '' },
        ],
      })

    const first = await bridge.getMessageReactionActors(
      conversation, 'm1', '2:128522', undefined, 2,
    )
    expect(first).toMatchObject({
      state: { reactions: [{ key: '2:128522', count: 5 }] },
      actors: [
        { reactionKey: '2:128522', actor: { userId: 'actor-a' } },
        { reactionKey: '2:128522', actor: { userId: 'actor-b' } },
      ],
      nextOffset: expect.any(String),
    })
    const second = await bridge.getMessageReactionActors(
      conversation, 'm1', '2:128522', first.nextOffset, 3,
    )
    expect(second).toMatchObject({
      actors: [
        { reactionKey: '2:128522', actor: { userId: 'actor-c' } },
        { reactionKey: '2:128522', actor: { userId: 'actor-d' } },
        { reactionKey: '2:128522', actor: { userId: 'actor-e' } },
      ],
    })
    expect(second.nextOffset).toBeUndefined()
    expect(f.msg.getMsgEmojiLikesList.mock.calls).toEqual([
      [expect.objectContaining({ peerUid: '1058754719' }), 'seq1', '128522', '2', '', false, 2],
      [expect.objectContaining({ peerUid: '1058754719' }), 'seq1', '128522', '2', 'next', false, 3],
    ])
  })

  it('normalizes numeric reaction actors to QQ UIDs and uses their QQNT direct avatar URLs', async () => {
    const f = fixture()
    f.setAvatarUrl('actor-uid', 'https://thirdqq.qlogo.cn/avatar/actor/140')
    f.setProfile({
      uid: 'actor-uid', uin: '3998401572', nick: '', remark: '', avatarUrl: '', coreInfo: { nick: 'Alice' },
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = await bridge.resolveConversation(2, '1058754719')
    const groupMessage = {
      ...f.message,
      chatType: 2 as const,
      peerUid: '1058754719',
      peerUin: '1058754719',
      emojiLikesList: [{ emojiType: '2', emojiId: '128522', likesCnt: '1', isClicked: false }],
    }
    f.msg.getMsgsByMsgId.mockResolvedValue({ result: 0, errMsg: '', msgList: [groupMessage] })
    f.msg.getMsgEmojiLikesList.mockResolvedValue({
      result: 0, errMsg: '', cookie: '', isFirstPage: true, isLastPage: true,
      emojiLikesList: [{ tinyId: '3998401572', nickName: '3998401572', headUrl: '' }],
    })

    await expect(bridge.getMessageReactions(conversation, 'm1')).resolves.toMatchObject({
      reactions: [{ recentActors: [{ userId: 'actor-uid' }] }],
    })
    await expect(bridge.getUser('actor-uid')).resolves.toMatchObject({
      id: 'actor-uid', numericId: '3998401572', name: 'Alice',
      avatar: { locator: { avatarUrl: 'https://thirdqq.qlogo.cn/avatar/actor/140' } },
    })
  })

  it('preserves uncatalogued reactions and gives successive native updates unique event IDs', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = await bridge.resolveConversation(2, '1058754719')
    const groupMessage = {
      ...f.message,
      chatType: 2 as const,
      peerUid: '1058754719',
      peerUin: '1058754719',
    }
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [groupMessage] })
    await bridge.getHistory(conversation)
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitMessages([{
      ...groupMessage,
      emojiLikesList: [{ emojiType: '2', emojiId: '999999', likesCnt: '1', isClicked: false }],
    }])
    const first = await events.next()
    expect(first.value).toMatchObject({
      type: 'message-reactions',
      context: { reactions: [{ key: '2:999999', count: 1 }] },
    })

    f.emitMessages([{
      ...groupMessage,
      emojiLikesList: [{ emojiType: '2', emojiId: '999999', likesCnt: '2', isClicked: false }],
    }])
    const second = await events.next()
    expect(second.value).toMatchObject({
      type: 'message-reactions',
      context: { reactions: [{ key: '2:999999', count: 2 }] },
    })
    expect(second.value && 'eventId' in second.value ? second.value.eventId : undefined)
      .not.toBe(first.value && 'eventId' in first.value ? first.value.eventId : undefined)

    f.emitMessages([{ ...groupMessage, sendStatus: 3 }])
    await expect(bridge.getMessageReactions(conversation, groupMessage.msgId)).resolves.toMatchObject({
      reactions: [{ key: '2:999999', count: 2 }],
    })
  })

  it('sniffs sysface animation bytes and falls back from plain PNG files in the APNG directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-reactions-'))
    tempPaths.push(root)
    const resourceRoot = join(root, 'global', 'nt_data', 'Emoji', 'emoji-resource')
    const staticPath = join(resourceRoot, 'sysface_res', 'static')
    const animatedPath = join(resourceRoot, 'sysface_res', 'apng')
    const emojiPath = join(resourceRoot, 'emoji_res')
    await Promise.all([
      mkdir(staticPath, { recursive: true }),
      mkdir(animatedPath, { recursive: true }),
      mkdir(emojiPath, { recursive: true }),
    ])
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X1n0WQAAAABJRU5ErkJggg==',
      'base64',
    )
    const apng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAACXBIWXMAAAABAAAAAQBPJcTWAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAAQAAAAEAAAAAAAAAAAAAEABQAAaBqIGAAAACVJREFUeJxj/MvA0MBAAWChRPOoARDAwkAhYBk1gGE0DBgoDwMAiy0Bu3X5t4YAAAAaZmNUTAAAAAEAAAAQAAAAEAAAAAAAAAAAAAEABQAA82lizAAAAClmZEFUAAAAAnicY2Rg+OfAQAFgoUTzqAEQwMJAIWAZNYBhNAwYKA8DAIoxAXwWfDc6AAAAAElFTkSuQmCC',
      'base64',
    )
    await Promise.all([
      writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({
        emoji: [{ QSid: '😊', QCid: '128522', AQLid: '0', QDes: '/嘿嘿' }],
        sysface: [{ QSid: '14', QDes: '/微笑' }, { QSid: '66', QDes: '/爱心' }],
      })),
      writeFile(join(staticPath, 's14.png'), png),
      writeFile(join(staticPath, 's66.png'), png),
      writeFile(join(animatedPath, 's14.png'), png),
      writeFile(join(animatedPath, 's66.png'), apng),
      writeFile(join(emojiPath, 'emoji_000.png'), png),
    ])
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, {
      selfUin: '10000', selfUid: 'self', userPath: join(root, 'account'),
    })
    vi.spyOn(bridge as any, 'packetClientForSession').mockReturnValue({
      getSysFaces: async () => [{
        faceId: '476', name: '/不是吧', url: 'https://face.qq.example/476.png',
        aniStickerType: 2, aniStickerPackId: 3, aniStickerId: 476, width: 240, height: 180,
      }],
    })
    await vi.waitFor(async () => expect((await bridge.getReactionCatalog()).available).toHaveLength(4))

    const catalog = await bridge.getReactionCatalog()
    expect(catalog.available).toEqual(expect.arrayContaining([
      expect.objectContaining({
        key: '2:128522',
        presentation: expect.objectContaining({
          type: 'custom', alt: '😊',
          resource: expect.objectContaining({ format: 'static', mimeType: 'image/png' }),
        }),
      }),
      expect.objectContaining({
        key: '1:14',
        presentation: expect.objectContaining({
          type: 'custom', alt: '🙂',
          resource: expect.objectContaining({
            format: 'static', mimeType: 'image/png', size: png.length,
            locator: { reactionKey: '1:14' },
          }),
        }),
      }),
      expect.objectContaining({
        key: '1:66',
        presentation: expect.objectContaining({
          type: 'custom', alt: '🙂',
          resource: expect.objectContaining({
            format: 'video', mimeType: 'video/webm', size: apng.length,
            locator: { reactionKey: '1:66' },
          }),
        }),
      }),
      expect.objectContaining({
        key: '1:476', title: '不是吧',
        presentation: expect.objectContaining({
          type: 'custom', alt: '🙂',
          resource: expect.objectContaining({ locator: { reactionKey: '1:476' } }),
        }),
      }),
    ]))
    expect(JSON.stringify(catalog)).not.toContain(root)
    const resource = await bridge.openReactionResource('1:14', { offset: 1, limit: 3 })
    expect(resource).toMatchObject({ mimeType: 'image/png', size: png.length, offset: 1, length: 3 })
    expect(await readStream(resource!.stream)).toEqual(png.subarray(1, 4))
    const animatedResource = await bridge.openReactionResource('1:66')
    expect(animatedResource).toMatchObject({ mimeType: 'image/apng', size: apng.length })
    expect(await readStream(animatedResource!.stream)).toEqual(apng)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(png, {
      status: 200, headers: { 'content-type': 'image/png' },
    })))
    const remoteResource = await bridge.openReactionResource('1:476', { offset: 1, limit: 3 })
    expect(remoteResource).toMatchObject({ mimeType: 'image/png', size: png.length, offset: 1, length: 3 })
    expect(await readStream(remoteResource!.stream)).toEqual(png.subarray(1, 4))
    await expect(bridge.openReactionResource('unknown')).resolves.toBeUndefined()
  })

  it('discovers the injected global reaction resources through XDG_CONFIG_HOME', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-reactions-xdg-'))
    tempPaths.push(root)
    const configRoot = join(root, '.config')
    const resourceRoot = join(
      configRoot, 'qqnt-bridge-injection', 'global', 'nt_data', 'Emoji', 'emoji-resource',
    )
    await Promise.all([
      mkdir(join(resourceRoot, 'sysface_res'), { recursive: true }),
      mkdir(join(resourceRoot, 'emoji_res'), { recursive: true }),
    ])
    await writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({
      emoji: [{ QSid: '👍', QCid: '76', AQLid: '76', QDes: '/赞' }],
      sysface: [],
    }))
    vi.stubEnv('XDG_CONFIG_HOME', configRoot)
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, {
      selfUin: '10000', selfUid: 'self', userPath: join(configRoot, 'QQ'),
    })

    await expect(bridge.getReactionCatalog()).resolves.toMatchObject({
      available: [{ key: '2:76', presentation: { type: 'emoji', emoticon: '👍' } }],
      maxSelected: 20,
    })
  })

  it('merges the official QQNT runtime emoji catalog when local metadata is stale', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-runtime-reactions-'))
    tempPaths.push(root)
    const resourceRoot = join(root, 'global', 'nt_data', 'Emoji', 'emoji-resource')
    await Promise.all([
      mkdir(join(resourceRoot, 'sysface_res', 'static'), { recursive: true }),
      mkdir(join(resourceRoot, 'sysface_res', 'apng'), { recursive: true }),
      mkdir(join(resourceRoot, 'emoji_res'), { recursive: true }),
    ])
    await writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({ emoji: [], sysface: [] }))
    const f = fixture()
    ;(f.session as any).getBaseEmojiService = () => ({
      fetchFullSysEmojis: vi.fn(async () => ({
        result: 0, errMsg: '', rsp: {
          normalPanelResult: {
            SysEmojiGroupList: [{ SysEmojiList: [{
              emojiId: '424', describe: '/续标识', animationWidth: 128, animationHeigh: 128,
            }] }],
            downloadInfo: [{ emojiId: '424', baseResDownloadUrl: 'https://face.qq.example/424.png' }],
          },
        },
      })),
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: join(root, 'account') })
    vi.spyOn(bridge as any, 'packetClientForSession').mockReturnValue({
      getSysFaces: async () => [], getSysFace: async () => undefined,
    })

    const catalog = await bridge.getReactionCatalog()
    expect(catalog.available).toHaveLength(1)
    expect(catalog.available[0]).toMatchObject({
      key: '1:424', title: '续标识',
      presentation: { type: 'custom', resource: { locator: { reactionKey: '1:424' } } },
    })
  })

  it('publishes a hidden native face as animated when its APNG is already on disk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-runtime-reaction-apng-'))
    tempPaths.push(root)
    const resourceRoot = join(root, 'global', 'nt_data', 'Emoji', 'emoji-resource')
    const cacheRoot = join(root, 'account', 'nt_data', 'Emoji', 'BaseEmojiSyastems', 'EmojiSystermResource')
    await Promise.all([
      mkdir(join(resourceRoot, 'sysface_res', 'static'), { recursive: true }),
      mkdir(join(resourceRoot, 'sysface_res', 'apng'), { recursive: true }),
      mkdir(join(resourceRoot, 'emoji_res'), { recursive: true }),
      mkdir(join(cacheRoot, '466', 'png'), { recursive: true }),
    ])
    const shipped = apngWithSize(128, 128)
    const cached = apngWithSize(128, 128)
    await Promise.all([
      // 402 is hidden from face_config.json, so only the native catalog lists
      // it, yet QQ still ships its APNG next to the static icon.
      writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({
        emoji: [], sysface: [{ QSid: '402', QDes: '/别说话', QHide: '1' }],
      })),
      writeFile(join(resourceRoot, 'sysface_res', 'apng', 's402.png'), shipped),
      writeFile(join(resourceRoot, 'sysface_res', 'static', 's402.png'), pngWithSize(128, 128)),
      // 466 exists only in the account's download cache, animated.
      writeFile(join(cacheRoot, '466', 'png', '466.png'), cached),
    ])
    const f = fixture()
    ;(f.session as any).getBaseEmojiService = () => ({
      fetchFullSysEmojis: vi.fn(async () => ({
        result: 0, errMsg: '', rsp: {
          normalPanelResult: {
            SysEmojiGroupList: [{ SysEmojiList: [
              { emojiId: '402', describe: '/别说话', animationWidth: 128, animationHeigh: 128 },
              { emojiId: '466', describe: '/羞羞哒', animationWidth: 128, animationHeigh: 128 },
              { emojiId: '777', describe: '/仅远端', animationWidth: 128, animationHeigh: 128 },
            ] }],
            downloadInfo: [
              { emojiId: '402', baseResDownloadUrl: 'https://face.qq.example/402_base.zip' },
              { emojiId: '466', baseResDownloadUrl: 'https://face.qq.example/466_base.zip' },
              { emojiId: '777', baseResDownloadUrl: 'https://face.qq.example/777_base.zip' },
            ],
          },
        },
      })),
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: join(root, 'account') })
    vi.spyOn(bridge as any, 'packetClientForSession').mockReturnValue({
      getSysFaces: async () => [], getSysFace: async () => undefined,
    })

    const catalog = await bridge.getReactionCatalog()
    const byKey = new Map(catalog.available.map((definition) => [definition.key, definition]))
    // The CDN base bundle only wraps the static icon; the animation on disk is
    // what the reaction must advertise and serve, or it never plays.
    for (const [key, bytes] of [['1:402', shipped], ['1:466', cached]] as const) {
      expect(byKey.get(key), key).toMatchObject({
        presentation: { type: 'custom', resource: { format: 'video', mimeType: 'video/webm', size: bytes.length } },
      })
      await expect(bridge.resolveReactionAssetMeta(key), key).resolves.toMatchObject({
        size: bytes.length, mimeType: 'image/apng', source: 'path',
      })
    }
    // A face with nothing on disk still falls back to its CDN icon.
    expect(byKey.get('1:777')).toMatchObject({
      presentation: { type: 'custom', resource: { format: 'static', mimeType: 'image/png' } },
    })
  })

  it('finds the account face cache under nt_qq_<hash> when userPath does not lead there', async () => {
    const home = await mkdtemp(join(tmpdir(), 'qqnt-home-'))
    tempPaths.push(home)
    const profile = join(home, '.config', 'qqnt-bridge-injection')
    const resourceRoot = join(profile, 'global', 'nt_data', 'Emoji', 'emoji-resource')
    const cacheRoot = join(profile, 'nt_qq_68ec66907a2a3679', 'nt_data', 'Emoji', 'BaseEmojiSyastems', 'EmojiSystermResource')
    await Promise.all([
      mkdir(join(resourceRoot, 'sysface_res', 'static'), { recursive: true }),
      mkdir(join(resourceRoot, 'sysface_res', 'apng'), { recursive: true }),
      mkdir(join(resourceRoot, 'emoji_res'), { recursive: true }),
      mkdir(join(cacheRoot, '466', 'png'), { recursive: true }),
    ])
    const cached = apngWithSize(128, 128)
    await Promise.all([
      writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({ emoji: [], sysface: [] })),
      writeFile(join(cacheRoot, '466', 'png', '466.png'), cached),
    ])
    const previousHome = process.env.HOME
    const previousXdg = process.env.XDG_CONFIG_HOME
    process.env.HOME = home
    delete process.env.XDG_CONFIG_HOME
    try {
      const f = fixture()
      ;(f.session as any).getBaseEmojiService = () => ({
        fetchFullSysEmojis: vi.fn(async () => ({
          result: 0, errMsg: '', rsp: {
            normalPanelResult: {
              SysEmojiGroupList: [{ SysEmojiList: [
                { emojiId: '466', describe: '/羞羞哒', animationWidth: 128, animationHeigh: 128 },
              ] }],
              downloadInfo: [{ emojiId: '466', baseResDownloadUrl: 'https://face.qq.example/466_base.zip' }],
            },
          },
        })),
      })
      const bridge = new QQKernelBridge()
      // Production reports a userPath whose parents never reach the
      // per-account nt_qq_<hash> directory QQ downloads faces into.
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: join(profile, 'global') })
      vi.spyOn(bridge as any, 'packetClientForSession').mockReturnValue({
        getSysFaces: async () => [], getSysFace: async () => undefined,
      })

      const catalog = await bridge.getReactionCatalog()
      expect(catalog.available.find((definition) => definition.key === '1:466')).toMatchObject({
        presentation: { type: 'custom', resource: { format: 'video', size: cached.length } },
      })
      await expect(bridge.resolveReactionAssetMeta('1:466')).resolves.toMatchObject({
        size: cached.length, mimeType: 'image/apng', source: 'path',
      })
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previousXdg
    }
  })

  it('prefers the cached APNG over a plain PNG QQ shipped in its apng directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-reaction-fake-apng-'))
    tempPaths.push(root)
    const resourceRoot = join(root, 'global', 'nt_data', 'Emoji', 'emoji-resource')
    const cacheRoot = join(root, 'account', 'nt_data', 'Emoji', 'BaseEmojiSyastems', 'EmojiSystermResource')
    await Promise.all([
      mkdir(join(resourceRoot, 'sysface_res', 'static'), { recursive: true }),
      mkdir(join(resourceRoot, 'sysface_res', 'apng'), { recursive: true }),
      mkdir(join(resourceRoot, 'emoji_res'), { recursive: true }),
      mkdir(join(cacheRoot, '344', 'apng'), { recursive: true }),
      mkdir(join(cacheRoot, '344', 'png'), { recursive: true }),
    ])
    const animation = apngWithSize(128, 128)
    await Promise.all([
      writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({
        emoji: [], sysface: [{ QSid: '344', QDes: '/大怨种' }],
      })),
      // QQ shipped a still frame where the animation belongs.
      writeFile(join(resourceRoot, 'sysface_res', 'apng', 's344.png'), pngWithSize(128, 128)),
      writeFile(join(resourceRoot, 'sysface_res', 'static', 's344.png'), pngWithSize(128, 128)),
      writeFile(join(cacheRoot, '344', 'apng', '344.png'), animation),
      writeFile(join(cacheRoot, '344', 'png', '344.png'), pngWithSize(128, 128)),
    ])
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: join(root, 'account') })
    vi.spyOn(bridge as any, 'packetClientForSession').mockReturnValue({
      getSysFaces: async () => [], getSysFace: async () => undefined,
    })

    const catalog = await bridge.getReactionCatalog()
    expect(catalog.available.find((definition) => definition.key === '1:344')).toMatchObject({
      title: '大怨种',
      presentation: { type: 'custom', resource: { format: 'video', size: animation.length } },
    })
    await expect(bridge.resolveReactionAssetMeta('1:344')).resolves.toMatchObject({
      size: animation.length, mimeType: 'image/apng', source: 'path',
    })
  })

  it('keeps the local reaction catalog when a native catalog step never responds', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-reaction-hang-'))
    tempPaths.push(root)
    const resourceRoot = join(root, 'global', 'nt_data', 'Emoji', 'emoji-resource')
    await Promise.all([
      mkdir(join(resourceRoot, 'sysface_res', 'static'), { recursive: true }),
      mkdir(join(resourceRoot, 'sysface_res', 'apng'), { recursive: true }),
      mkdir(join(resourceRoot, 'emoji_res'), { recursive: true }),
    ])
    await Promise.all([
      writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({
        emoji: [], sysface: [{ QSid: '14', QDes: '/微笑' }],
      })),
      writeFile(join(resourceRoot, 'sysface_res', 'static', 's14.png'), pngWithSize(128, 128)),
    ])
    const f = fixture()
    const bridge = new QQKernelBridge({ reactionNativeStepTimeoutMs: 25, reactionCatalogLoadTimeoutMs: 2_000 })
    // Both native catalogs only enrich the catalog and neither ever settles.
    vi.spyOn(bridge as any, 'packetClientForSession').mockReturnValue({
      getSysFaces: () => new Promise(() => {}), getSysFace: async () => undefined,
    })
    ;(f.session as any).getBaseEmojiService = () => ({
      fetchFullSysEmojis: () => new Promise(() => {}),
    })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: join(root, 'account') })

    const startedAt = Date.now()
    const catalog = await bridge.getReactionCatalog()
    // Each stuck step costs its own bounded budget, never the whole request.
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(catalog.available).toEqual([
      expect.objectContaining({ key: '1:14', title: '微笑' }),
    ])
  })

  it('abandons a stuck catalog load so the next request starts a fresh attempt', async () => {
    // No attach here: the background catalog refresh it starts would race the
    // assertion with an attempt of its own.
    const bridge = new QQKernelBridge({ reactionCatalogLoadTimeoutMs: 20 })
    let attempts = 0
    const load = vi.spyOn(bridge as any, 'loadReactionCatalog').mockImplementation(() => {
      attempts += 1
      return attempts === 1 ? new Promise(() => {}) : Promise.resolve()
    })

    // The first load never settles, so its shared attempt must time out...
    await expect(bridge.getReactionCatalog()).rejects.toThrow('QQ reaction catalog request timed out')
    // ...and the next request must start a fresh load instead of reusing it.
    await expect(bridge.getReactionCatalog()).resolves.toMatchObject({ available: [] })
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('sizes a wide reaction face from its inline icon instead of the canvas', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-runtime-reaction-icon-'))
    tempPaths.push(root)
    const resourceRoot = join(root, 'global', 'nt_data', 'Emoji', 'emoji-resource')
    await Promise.all([
      mkdir(join(resourceRoot, 'sysface_res', 'static'), { recursive: true }),
      mkdir(join(resourceRoot, 'sysface_res', 'apng'), { recursive: true }),
      mkdir(join(resourceRoot, 'emoji_res'), { recursive: true }),
    ])
    const icon = pngWithSize(128, 128)
    await Promise.all([
      writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({ emoji: [], sysface: [] })),
      writeFile(join(resourceRoot, 'sysface_res', 'static', 's416.png'), icon),
    ])
    const f = fixture()
    ;(f.session as any).getBaseEmojiService = () => ({
      fetchFullSysEmojis: vi.fn(async () => ({
        result: 0, errMsg: '', rsp: {
          normalPanelResult: {
            SysEmojiGroupList: [{ SysEmojiList: [{
              emojiId: '416', describe: '/中龙舟', animationWidth: 192, animationHeigh: 76,
            }] }],
            downloadInfo: [{ emojiId: '416', baseResDownloadUrl: 'https://face.qq.example/416.zip' }],
          },
        },
      })),
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: join(root, 'account') })
    vi.spyOn(bridge as any, 'packetClientForSession').mockReturnValue({
      getSysFaces: async () => [], getSysFace: async () => undefined,
    })

    // QQ advertises the wide 大表情 canvas, but a reaction cell renders the
    // square icon this face ships, so the definition must describe that icon.
    const catalog = await bridge.getReactionCatalog()
    expect(catalog.available).toHaveLength(1)
    expect(catalog.available[0]).toMatchObject({
      key: '1:416', title: '中龙舟',
      presentation: { type: 'custom', resource: { width: 128, height: 128 } },
    })
    // The message face of the same face keeps serving the icon from disk with
    // its own geometry, so both renderings agree on the file they describe.
    await expect(bridge.resolveStickerAssetMeta({
      kind: 'sysface', faceId: '416', animated: false,
    })).resolves.toMatchObject({ size: icon.length, width: 128, height: 128, source: 'path' })
  })
  it('unwraps ZIP face bundles and publishes their size and content identity', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-reaction-bundles-'))
    tempPaths.push(root)
    const resourceRoot = join(root, 'global', 'nt_data', 'Emoji', 'emoji-resource')
    await Promise.all([
      mkdir(join(resourceRoot, 'sysface_res', 'static'), { recursive: true }),
      mkdir(join(resourceRoot, 'emoji_res'), { recursive: true }),
    ])
    const square = pngWithSize(128, 128)
    const canvas = pngWithSize(480, 190)
    await Promise.all([
      writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({
        emoji: [], sysface: [{ QSid: '14', QDes: '/微笑' }],
      })),
      writeFile(join(resourceRoot, 'sysface_res', 'static', 's14.png'), square),
    ])
    const f = fixture()
    ;(f.session as any).getBaseEmojiService = () => ({
      fetchFullSysEmojis: vi.fn(async () => ({
        result: 0, errMsg: '', rsp: {
          normalPanelResult: {
            SysEmojiGroupList: [{ SysEmojiList: [
              { emojiId: '424', describe: '/续标识', animationWidth: 128, animationHeigh: 128 },
              { emojiId: '416', describe: '/中龙舟', animationWidth: 192, animationHeigh: 76 },
            ] }],
            downloadInfo: [
              { emojiId: '424', baseResDownloadUrl: 'https://face.qq.example/424.zip' },
              { emojiId: '416', baseResDownloadUrl: 'https://face.qq.example/416.zip' },
            ],
          },
        },
      })),
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: join(root, 'account') })
    vi.spyOn(bridge as any, 'packetClientForSession').mockReturnValue({
      getSysFaces: async () => [], getSysFace: async () => undefined,
    })
    await vi.waitFor(async () => expect((await bridge.getReactionCatalog()).available).toHaveLength(3))

    const bundles = new Map<string, Buffer>([
      ['424', zipFaceBundle([['424/png/424.png', square], ['424/png/424_0.png', pngWithSize(512, 512)]])],
      ['416', zipFaceBundle([['416/png/416.png', square], ['416/png/416_0.png', canvas]])],
    ])
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const body = bundles.get(String(input).includes('416') ? '416' : '424')!
      if (new Headers(init?.headers).has('range')) {
        // QQ's CDN answers the tail request that only needs the directory.
        return new Response(body.subarray(Math.max(0, body.length - 4096)), { status: 206 })
      }
      return new Response(body, { status: 200, headers: { 'content-type': 'image/png' } })
    })
    vi.stubGlobal('fetch', fetchMock)

    const meta = await bridge.resolveReactionAssetMeta('1:424')
    expect(meta).toEqual({
      size: square.length,
      version: faceAssetVersion(square),
      mimeType: 'image/png',
      width: 128,
      height: 128,
      entry: '424/png/424.png',
      source: 'bundle',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const whole = await bridge.openReactionResource('1:424')
    expect(whole).toMatchObject({ mimeType: 'image/png', size: square.length, offset: 0, length: square.length })
    expect(await readStream(whole!.stream)).toEqual(square)

    const ranged = await bridge.openReactionResource('1:424', { offset: 4, limit: 8 })
    expect(ranged).toMatchObject({ mimeType: 'image/png', size: square.length, offset: 4, length: 8 })
    expect(await readStream(ranged!.stream)).toEqual(square.subarray(4, 12))

    // The catalog advertises the wide canvas a face plays in a message, but a
    // reaction renders the square icon the same bundle wraps: the served bytes
    // and the published geometry both describe that icon.
    const reaction = await bridge.openReactionResource('1:416')
    expect(reaction).toMatchObject({ mimeType: 'image/png', size: square.length })
    expect(await readStream(reaction!.stream)).toEqual(square)
    expect(await bridge.resolveReactionAssetMeta('1:416')).toMatchObject({
      size: square.length,
      version: faceAssetVersion(square),
      width: 128,
      height: 128,
    })

    // The message face of the same face keeps the wide 大表情 canvas, so the two
    // renderings never collapse into one document.
    expect(await bridge.resolveStickerAssetMeta({
      kind: 'sysface', faceId: '416', animated: false,
    })).toMatchObject({ size: canvas.length, width: 480, height: 190 })

    // Faces backed by local files report their on-disk size and modification time.
    const local = await bridge.resolveReactionAssetMeta('1:14')
    expect(local).toMatchObject({ size: square.length, source: 'path', mimeType: 'image/png' })
    expect(local!.version).toBeGreaterThan(0)

    // A remote change is detected once the metadata TTL expires, and the stale
    // payload is not served under the previous identity.
    bundles.set('424', zipFaceBundle([['424/png/424.png', canvas], ['424/png/424_0.png', pngWithSize(512, 512)]]))
    const changed = await bridge.resolveReactionAssetMeta('1:424', { maxAgeMs: 0 })
    expect(changed).toMatchObject({
      size: canvas.length, version: faceAssetVersion(canvas), source: 'bundle',
    })
    const refreshed = await bridge.openReactionResource('1:424')
    expect(refreshed?.size).toBe(canvas.length)
    expect(await readStream(refreshed!.stream)).toEqual(canvas)
  })

  it('does not expose or write reactions in direct conversations', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = (await bridge.getDialogs()).conversations[0]

    await expect(bridge.getMessageReactions(conversation, 'm1'))
      .resolves.toEqual({ reactions: [], maxSelected: 0 })
    await expect(bridge.setMessageReactions(conversation, 'm1', ['1:14']))
      .rejects.toThrow('unavailable in direct conversations')
    expect(f.msg.setMsgEmojiLikes).not.toHaveBeenCalled()
  })

  it('uses the final group msgSeq and accepts an idempotent reaction add', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = await bridge.resolveConversation(2, '1058754719')
    const optimistic = {
      ...f.message, msgId: 'group-message', msgSeq: 'old-seq', chatType: 2,
      peerUid: '1058754719', peerUin: '1058754719', sendStatus: 1,
    }
    const confirmed = { ...optimistic, msgSeq: 'final-seq', sendStatus: 2 }
    f.msg.getMsgsByMsgId.mockResolvedValue({ result: 0, errMsg: '', msgList: [optimistic] })
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [confirmed] })
    f.msg.setMsgEmojiLikes.mockResolvedValue({ result: 65002, errMsg: '已经设置过该表情' })
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    await expect(bridge.setMessageReactions(conversation, 'group-message', ['1:14']))
      .resolves.toMatchObject({ reactions: [{ key: '1:14', selected: true }] })
    expect(f.msg.setMsgEmojiLikes).toHaveBeenCalledWith(
      expect.objectContaining({ chatType: 2, peerUid: '1058754719' }),
      'final-seq', '14', '1', true,
    )
    await expect(events.next()).resolves.toMatchObject({
      value: {
        type: 'message-reactions',
        target: { conversationId: '1058754719', messageId: 'group-message' },
        context: { reactions: [{ key: '1:14', selected: true }] },
      },
    })
  })


  it('enriches pending group-join requests with the requester QQ level', async () => {
    const f = fixture()
    f.profileLevels.set('join-uid', 58)
    f.profileQqNumbers.set('join-uid', '1234567')
    f.group.getSingleScreenNotifies.mockImplementation(async (doubt: boolean, startSeq: string) => (
      !doubt && !startSeq
        ? { notifies: [
          { seq: '31', type: 7, status: 1, group: { groupCode: '123', groupName: 'Group' }, user1: { uid: 'join-uid', nickName: 'Joiner' }, postscript: 'let me in' },
        ] }
        : { notifies: [] }
    ))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    const page = await bridge.getRequests()
    expect(page.requests).toHaveLength(1)
    // 初始 dispatch（无等级）与等级到达后的重发都会推送，等待带等级的那条。
    for (let index = 0; index < 4; index++) {
      const event = await events.next()
      if (event.value?.type === 'request' && event.value.request.requester.level === 58) break
    }
    expect(f.profile.fetchUserDetailInfo).toHaveBeenCalledWith('BuddyProfileStore', ['join-uid'], 1, [0])
    expect((await bridge.getRequests()).requests).toEqual([
      expect.objectContaining({ requester: { id: 'join-uid', name: 'Joiner', level: 58, uin: '1234567' } }),
    ])
  })

  it('maps only native pending requests, publishes listener updates, and resolves them idempotently', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [
      { friendUid: 'friend-uid', reqTime: '11', isInitiator: false, isDecide: false, friendNick: 'Friend', extWords: 'hello' },
      { friendUid: 'outgoing-uid', reqTime: '12', isInitiator: true, isDecide: false },
    ] })
    f.group.getSingleScreenNotifies.mockImplementation(async (doubt, startSeq) => (
      !doubt && !startSeq
        ? { notifies: [
          { seq: '21', type: 7, status: 1, group: { groupCode: '123', groupName: 'Group' }, user1: { uid: 'join-uid', nickName: 'Joiner' }, postscript: 'please join', actionTime: '22' },
          { seq: '22', type: 7, status: 2, group: { groupCode: '123' }, user1: { uid: 'resolved-uid' } },
          { seq: '23', type: 8, status: 1, group: { groupCode: '123' }, user1: { uid: 'other-uid' } },
        ] }
        : { notifies: [] }
    ))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const page = await bridge.getRequests()
    expect(page.requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'friend', status: 'pending', requester: { id: 'friend-uid', name: 'Friend' }, message: 'hello' }),
      expect.objectContaining({ kind: 'group-join', status: 'pending', requester: { id: 'join-uid', name: 'Joiner' }, group: { id: '123', name: 'Group' } }),
    ]))
    expect(page.requests).toHaveLength(2)

    const events = bridge.subscribe()[Symbol.asyncIterator]()
    f.emitBuddyRequests([
      { friendUid: 'friend-uid', reqTime: '11', isInitiator: false, isDecide: false, friendNick: 'Friend', extWords: 'hello' },
      { friendUid: 'live-uid', reqTime: '13', isInitiator: false, isDecide: false },
    ])
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'request', request: { kind: 'friend', requester: { id: 'live-uid' }, status: 'pending' } },
    })

    const friend = page.requests.find((request) => request.kind === 'friend')!
    await expect(bridge.resolveRequest(friend.id, 'accept')).resolves.toMatchObject({ status: 'accepted' })
    expect(f.buddy.approvalFriendRequest).toHaveBeenCalledWith({ friendUid: 'friend-uid', reqTime: '11', accept: true })
    await expect(bridge.resolveRequest(friend.id, 'accept')).resolves.toMatchObject({ status: 'accepted' })
    await expect(bridge.resolveRequest(friend.id, 'reject')).rejects.toThrow('different action')

    const group = page.requests.find((request) => request.kind === 'group-join')!
    await expect(bridge.resolveRequest(group.id, 'reject')).resolves.toMatchObject({ status: 'rejected' })
    expect(f.group.operateSysNotify).toHaveBeenCalledWith(false, {
      operateType: 2,
      targetMsg: { seq: '21', type: 7, groupCode: '123', postscript: 'please join' },
    })
  })

  it('reads filtered friend requests through their correlated doubt channel without approving them', async () => {
    const f = fixture()
    const regular = { friendUid: 'same-user', reqTime: '11', isInitiator: false, isDecide: false }
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [regular] })
    const getDoubtBuddyReq = vi.fn<NonNullable<KernelBuddyService['getDoubtBuddyReq']>>(async () => ({ result: 0, errMsg: '' }))
    f.buddy.getDoubtBuddyReq = getDoubtBuddyReq
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const listed = bridge.getRequests('friend')
    await vi.waitFor(() => expect(f.buddy.getBuddyReq).toHaveBeenCalledWith())
    await vi.waitFor(() => expect(getDoubtBuddyReq).toHaveBeenCalledOnce())
    const [reqId, count, cookie] = getDoubtBuddyReq.mock.calls[0]
    expect([count, cookie]).toEqual([100, ''])

    f.emitDoubtBuddyRequests({
      reqId: 'stale-request', doubtList: [{ uid: 'stale-user', reqTime: '10', nick: 'Stale' }],
    })
    f.emitDoubtBuddyRequests({
      reqId, doubtList: [{ uid: 'same-user', reqTime: '11', nick: 'Filtered', msg: 'please add me', reason: 'QQ 风险提示' }],
    })
    const page = await listed
    const doubt = page.requests.find((request) => request.source === 'doubt')!
    const normal = page.requests.find((request) => request.source === undefined)!
    expect(page.requests).toHaveLength(2)
    expect(doubt).toMatchObject({
      kind: 'friend', status: 'pending', requester: { id: 'same-user', name: 'Filtered' },
      message: 'please add me', reason: 'QQ 风险提示', timestamp: '11', source: 'doubt',
    })
    expect(doubt.id).not.toBe(normal.id)
    await expect(bridge.resolveRequest(doubt.id, 'accept')).rejects.toThrow(
      'filtered QQ friend requests must be handled in the QQ client',
    )
    expect(f.buddy.approvalFriendRequest).not.toHaveBeenCalled()
  })

  it('coalesces concurrent friend refreshes across normal and doubt channels', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [
      { friendUid: 'regular', reqTime: '1', isInitiator: false, isDecide: false },
    ] })
    const getDoubtBuddyReq = vi.fn<NonNullable<KernelBuddyService['getDoubtBuddyReq']>>(async (reqId) => ({
      reqId, doubtList: [{ uid: 'filtered', reqTime: '2', nick: 'Filtered' }],
    }))
    f.buddy.getDoubtBuddyReq = getDoubtBuddyReq
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const [first, second] = await Promise.all([bridge.getRequests('friend'), bridge.getRequests('friend')])
    expect(f.buddy.getBuddyReq).toHaveBeenCalledOnce()
    expect(getDoubtBuddyReq).toHaveBeenCalledOnce()
    expect(first.requests).toEqual(second.requests)
    expect(first.requests).toHaveLength(2)
    expect(new Set(first.requests.map((request) => request.id)).size).toBe(2)
  })

  it('ignores timed-out doubt callbacks without contaminating the next friend refresh', async () => {
    vi.useFakeTimers()
    try {
      const f = fixture()
      f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [] })
      const getDoubtBuddyReq = vi.fn<NonNullable<KernelBuddyService['getDoubtBuddyReq']>>(async () => ({ result: 0, errMsg: '' }))
      f.buddy.getDoubtBuddyReq = getDoubtBuddyReq
      const bridge = new QQKernelBridge()
      vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

      const timedOut = bridge.getRequests('friend')
      const rejected = expect(timedOut).rejects.toThrow('QQNT request refresh failed')
      await Promise.resolve()
      const firstReqId = getDoubtBuddyReq.mock.calls[0][0]
      await vi.advanceTimersByTimeAsync(1_500)
      await rejected

      let settled = false
      const retried = bridge.getRequests('friend').then((page) => { settled = true; return page })
      await Promise.resolve()
      expect(getDoubtBuddyReq).toHaveBeenCalledTimes(2)
      const secondReqId = getDoubtBuddyReq.mock.calls[1][0]
      f.emitDoubtBuddyRequests({
        reqId: firstReqId, doubtList: [{ uid: 'late', reqTime: '1', nick: 'Late' }],
      })
      await Promise.resolve()
      expect(settled).toBe(false)
      f.emitDoubtBuddyRequests({
        reqId: secondReqId, doubtList: [{ uid: 'fresh', reqTime: '2', nick: 'Fresh' }],
      })
      await expect(retried).resolves.toMatchObject({
        requests: [{ requester: { id: 'fresh' }, source: 'doubt' }],
      })
      expect((await bridge.getRequests('friend')).requests.map((request) => request.requester.id)).toEqual(['fresh'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores request callbacks queued by a detached attachment', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [] })
    f.group.getSingleScreenNotifies.mockResolvedValue({ notifies: [] })
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'account-a', userPath: '/tmp' })
    bridge.detach()
    bridge.attach(f.kernel, f.session, { selfUin: '20000', selfUid: 'account-b', userPath: '/tmp' })
    await bridge.getRequests()
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitHistoricalBuddyRequests(0, [{ friendUid: 'account-a-friend', reqTime: '1', isInitiator: false, isDecide: false }])
    f.emitHistoricalGroupRequests(0, false, [
      { seq: '1', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'account-a-joiner' } },
    ])
    await new Promise(setImmediate)
    expect((await bridge.getRequests()).requests).toEqual([])
    const received = await Promise.race([
      events.next(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 10)),
    ])
    expect(received).toBe('timeout')
  })

  it('preserves the new session group waiter when an old native getter completes', async () => {
    vi.useFakeTimers()
    try {
      const f = fixture()
      let finishOld!: (value: unknown) => void
      f.group.getSingleScreenNotifies.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve }))
        .mockImplementation(async (doubt) => doubt ? { notifies: [] } : { result: 0, errMsg: '' })
      const bridge = new QQKernelBridge()
      vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'account-a', userPath: '/tmp' })
      const old = bridge.getRequests('group-join')
      bridge.attach(f.kernel, f.session, { selfUin: '20000', selfUid: 'account-b', userPath: '/tmp' })
      const current = bridge.getRequests('group-join')
      expect(f.group.getSingleScreenNotifies).toHaveBeenCalledTimes(2)

      finishOld({ notifies: [{ seq: 'old', type: 7, status: 1,
        group: { groupCode: '123' }, user1: { uid: 'account-a-joiner' } }] })
      await old
      f.emitGroupRequests(false, [{ seq: 'new', type: 7, status: 1,
        group: { groupCode: '123' }, user1: { uid: 'account-b-joiner' } }])
      await Promise.all([
        expect(current).resolves.toMatchObject({ requests: [{ requester: { id: 'account-b-joiner' } }] }),
        vi.advanceTimersByTimeAsync(1_500),
      ])
      expect(f.group.getSingleScreenNotifies.mock.calls).toEqual([
        [false, '', 100], [false, '', 100], [true, '', 100],
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses stable non-reversible request IDs', async () => {
    const records = [
      { friendUid: 'uid-secret-one', reqTime: '111', isInitiator: false, isDecide: false },
      { friendUid: 'uid-secret-two', reqTime: '222', isInitiator: false, isDecide: false },
    ]
    const leftFixture = fixture()
    leftFixture.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: records })
    const left = new QQKernelBridge()
    vi.spyOn(left as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    left.attach(leftFixture.kernel, leftFixture.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const leftIds = (await left.getRequests('friend')).requests.map((request) => request.id)

    const rightFixture = fixture()
    rightFixture.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: records })
    const right = new QQKernelBridge()
    vi.spyOn(right as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    right.attach(rightFixture.kernel, rightFixture.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const rightIds = (await right.getRequests('friend')).requests.map((request) => request.id)

    expect(leftIds).toEqual(rightIds)
    expect(new Set(leftIds).size).toBe(2)
    for (const id of leftIds) {
      expect(Buffer.from(id.slice('request:'.length), 'base64url').toString('utf8')).not.toContain('uid-secret')
      expect(id).not.toContain('111')
      expect(id).not.toContain('222')
    }
  })

  it('times out hung native request getters and permits retry', async () => {
    for (const kind of ['friend', 'group-join'] as const) {
      vi.useFakeTimers()
      try {
        const f = fixture()
        if (kind === 'friend') {
          f.buddy.getBuddyReq.mockImplementationOnce(() => new Promise(() => {}))
            .mockResolvedValue({ buddyReqs: [] })
        } else {
          f.group.getSingleScreenNotifies.mockImplementationOnce(() => new Promise(() => {}))
            .mockResolvedValue({ notifies: [] })
        }
        const bridge = new QQKernelBridge()
        vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
        bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
        const hung = bridge.getRequests(kind)
        const rejected = expect(hung).rejects.toThrow('QQNT request refresh failed')
        await vi.advanceTimersByTimeAsync(1_500)
        await rejected
        await expect(bridge.getRequests(kind)).resolves.toMatchObject({ requests: [] })
      } finally {
        vi.useRealTimers()
      }
    }
  })

  it('rejects a resolution completed after detach and reattach', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [
      { friendUid: 'friend', reqTime: '1', isInitiator: false, isDecide: false },
    ] })
    let resolveApproval!: (value: unknown) => void
    f.buddy.approvalFriendRequest.mockImplementationOnce(() => new Promise((resolve) => { resolveApproval = resolve }))
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const request = (await bridge.getRequests('friend')).requests[0]
    const resolution = bridge.resolveRequest(request.id, 'accept')
    bridge.detach()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    resolveApproval({ result: 0, errMsg: '' })
    await expect(resolution).rejects.toThrow('session changed')
  })

  it('waits for each native request source independently', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ result: 0, errMsg: '' })
    f.group.getSingleScreenNotifies.mockResolvedValue({ result: 0, errMsg: '' })
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    let settled = false
    const listed = bridge.getRequests().then((page) => { settled = true; return page })
    await Promise.resolve()
    expect(f.buddy.getBuddyReq).toHaveBeenCalledOnce()
    expect(f.group.getSingleScreenNotifies).toHaveBeenCalledOnce()

    f.emitGroupRequests(true, [], 'wrong-queue-cursor')
    f.emitBuddyRequests([{ friendUid: 'friend', reqTime: '1', isInitiator: false, isDecide: false }])
    await Promise.resolve()
    expect(settled).toBe(false)
    f.emitGroupRequests(false, [])
    await new Promise(setImmediate)
    expect(f.group.getSingleScreenNotifies).toHaveBeenCalledTimes(2)
    expect(f.group.getSingleScreenNotifies).toHaveBeenLastCalledWith(true, '', 100)
    expect(settled).toBe(false)
    f.emitGroupRequests(true, [])
    await expect(listed).resolves.toMatchObject({ requests: [{ kind: 'friend' }] })
  })

  it('ignores delayed group pages and live deltas while waiting for the active page', async () => {
    const f = fixture()
    const calls: Array<{ doubt: boolean, startSeq: string }> = []
    f.group.getSingleScreenNotifies.mockImplementation(async (doubt, startSeq) => {
      calls.push({ doubt, startSeq })
      if (doubt) return { notifies: [] }
      return { result: 0, errMsg: '' }
    })
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    let settled = false
    const listed = bridge.getRequests('group-join').then((page) => { settled = true; return page })
    await Promise.resolve()
    expect(calls).toEqual([{ doubt: false, startSeq: '' }])

    const page1 = [{ seq: '1', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'page-one' } }]
    f.emitGroupRequests(false, page1, 'page-2')
    await new Promise(setImmediate)
    expect(calls).toEqual([{ doubt: false, startSeq: '' }, { doubt: false, startSeq: 'page-2' }])

    f.emitGroupRequests(false, page1, 'page-2')
    f.emitGroupRequestUpdate(false, [{ seq: 'live', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'live' } }])
    await new Promise(setImmediate)
    expect(calls).toHaveLength(2)
    expect(settled).toBe(false)

    f.emitGroupRequests(false, [{ seq: '2', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'page-two' } }])
    await expect(listed).resolves.toMatchObject({
      requests: expect.arrayContaining([
        expect.objectContaining({ requester: { id: 'page-one' } }),
        expect.objectContaining({ requester: { id: 'page-two' } }),
      ]),
    })
  })

  it('drains both paginated native group request queues and preserves blank postscript for approval', async () => {
    const f = fixture()
    const calls: Array<{ doubt: boolean, startSeq: string }> = []
    f.group.getSingleScreenNotifies.mockImplementation(async (doubt, startSeq) => {
      calls.push({ doubt, startSeq })
      if (!doubt && startSeq === '') return {
        nextStartSeq: 'false-next',
        notifies: [{ seq: '1', type: 7, status: 1, group: { groupCode: '100' }, user1: { uid: 'false-first' } }],
      }
      if (!doubt && startSeq === 'false-next') return {
        notifies: [{ seq: '2', type: 7, status: 1, group: { groupCode: '100' }, user1: { uid: 'false-second' } }],
      }
      if (doubt && startSeq === '') return {
        nextStartSeq: 'true-next',
        notifies: [{ seq: '3', type: 7, status: 1, group: { groupCode: '200' }, user1: { uid: 'true-first' } }],
      }
      return {
        notifies: [{ seq: '4', type: 7, status: 1, group: { groupCode: '200' }, user1: { uid: 'true-second' } }],
      }
    })
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const page = await bridge.getRequests('group-join')
    expect(calls).toEqual([
      { doubt: false, startSeq: '' }, { doubt: false, startSeq: 'false-next' },
      { doubt: true, startSeq: '' }, { doubt: true, startSeq: 'true-next' },
    ])
    expect(page).not.toHaveProperty('nativeNextStartSeq')
    expect(page.requests.map((request) => request.requester.id).sort()).toEqual([
      'false-first', 'false-second', 'true-first', 'true-second',
    ])
    const events = bridge.subscribe()[Symbol.asyncIterator]()
    f.emitGroupRequests(false, [
      { seq: '5', type: 7, status: 1, group: { groupCode: '100' }, user1: { uid: 'listener-user' } },
    ])
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'request', request: { kind: 'group-join', requester: { id: 'listener-user' } } },
    })
    const blankPostscript = page.requests.find((request) => request.requester.id === 'false-first')!
    await bridge.resolveRequest(blankPostscript.id, 'accept')
    expect(f.group.operateSysNotify).toHaveBeenCalledWith(false, {
      operateType: 1,
      targetMsg: { seq: '1', type: 7, groupCode: '100', postscript: ' ' },
    })
  })

  it.each([0, '0'])('stops both group queues at terminal cursor %j', async (terminal) => {
    const f = fixture()
    f.group.getSingleScreenNotifies.mockImplementation(async (doubt, startSeq) => ({
      nextStartSeq: startSeq === '' ? 'next' : terminal,
      notifies: [{ seq: startSeq || 'first', type: 7, status: 1,
        group: { groupCode: '123' }, user1: { uid: `${doubt}:${startSeq}` } }],
    }))
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    expect((await bridge.getRequests('group-join')).requests).toHaveLength(4)
    expect(f.group.getSingleScreenNotifies.mock.calls).toEqual([
      [false, '', 100], [false, 'next', 100], [true, '', 100], [true, 'next', 100],
    ])
  })

  it.each([false, true])('retries identical group pages after a listener timeout in doubt=%s', async (failingDoubt) => {
    vi.useFakeTimers()
    try {
      const f = fixture()
      let retry = false
      f.group.getSingleScreenNotifies.mockImplementation(async (doubt, startSeq) => {
        if (retry || doubt !== failingDoubt || startSeq === '') {
          queueMicrotask(() => f.emitGroupRequests(doubt, [{
            seq: startSeq || 'first', type: 7, status: 1,
            group: { groupCode: '123' }, user1: { uid: `${doubt}:${startSeq}` },
          }], startSeq === '' ? 'next' : ''))
        }
        return { result: 0, errMsg: '' }
      })
      const bridge = new QQKernelBridge()
      vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      const failed = expect(bridge.getRequests('group-join')).rejects.toThrow('getSingleScreenNotifies listener timed out')
      await vi.advanceTimersByTimeAsync(1_500)
      await failed

      retry = true
      f.group.getSingleScreenNotifies.mockClear()
      const retried = Promise.all([bridge.getRequests('group-join'), bridge.getRequests('group-join')])
      await Promise.all([
        expect(retried).resolves.toMatchObject([
          { requests: expect.any(Array) }, { requests: expect.any(Array) },
        ]),
        vi.advanceTimersByTimeAsync(1_500),
      ])
      const [first, second] = await retried
      expect(first.requests).toHaveLength(4)
      expect(second.requests).toEqual(first.requests)
      expect(f.group.getSingleScreenNotifies.mock.calls).toEqual([
        [false, '', 100], [false, 'next', 100], [true, '', 100], [true, 'next', 100],
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects repeated group pagination cursors for either doubt queue', async () => {
    for (const failingDoubt of [false, true]) {
      const f = fixture()
      f.group.getSingleScreenNotifies.mockImplementation(async (doubt, startSeq) => {
        if (doubt !== failingDoubt) return { notifies: [] }
        return { nextStartSeq: startSeq || 'repeat', notifies: [] }
      })
      const bridge = new QQKernelBridge()
      vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      await expect(bridge.getRequests('group-join')).rejects.toThrow('QQNT request refresh failed')
    }
  })

  it('rejects a group pagination continuation after the page limit', async () => {
    const f = fixture()
    let falsePages = 0
    f.group.getSingleScreenNotifies.mockImplementation(async (doubt) => {
      if (doubt) return { notifies: [] }
      falsePages++
      return { nextStartSeq: String(falsePages), notifies: [] }
    })
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await expect(bridge.getRequests('group-join')).rejects.toThrow('QQNT request refresh failed')
    expect(falsePages).toBe(100)
  })

  it('shares the initial friend refresh with an immediate request list call', async () => {
    const f = fixture()
    let resolveBuddy!: (value: unknown) => void
    f.buddy.getBuddyReq.mockImplementationOnce(() => new Promise((resolve) => { resolveBuddy = resolve }))
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { refreshContacts(): Promise<void> }, 'refreshContacts').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const page = bridge.getRequests('friend')
    await Promise.resolve()
    expect(f.buddy.getBuddyReq).toHaveBeenCalledOnce()
    resolveBuddy({ buddyReqs: [] })
    await page
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(f.buddy.getBuddyReq).toHaveBeenCalledOnce()
  })

  it('serializes concurrent friend and group request resolutions', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [
      { friendUid: 'friend', reqTime: '1', isInitiator: false, isDecide: false },
    ] })
    f.group.getSingleScreenNotifies.mockResolvedValue({ notifies: [
      { seq: '2', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'joiner' } },
      { seq: '3', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'retry-joiner' } },
    ] })
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const requests = (await bridge.getRequests()).requests
    const friend = requests.find((request) => request.kind === 'friend')!
    const group = requests.find((request) => request.kind === 'group-join' && request.requester.id === 'joiner')!
    const retryGroup = requests.find((request) => request.kind === 'group-join' && request.requester.id === 'retry-joiner')!

    let resolveFriend!: (value: unknown) => void
    f.buddy.approvalFriendRequest.mockImplementationOnce(() => new Promise((resolve) => { resolveFriend = resolve }))
    const friendAccept = bridge.resolveRequest(friend.id, 'accept')
    const friendSameAction = bridge.resolveRequest(friend.id, 'accept')
    const friendOppositeAction = bridge.resolveRequest(friend.id, 'reject')
    expect(f.buddy.approvalFriendRequest).toHaveBeenCalledOnce()
    resolveFriend({ result: 0, errMsg: '' })
    await expect(friendAccept).resolves.toMatchObject({ status: 'accepted' })
    await expect(friendSameAction).resolves.toMatchObject({ status: 'accepted' })
    await expect(friendOppositeAction).rejects.toThrow('different action')
    expect(f.buddy.approvalFriendRequest).toHaveBeenCalledOnce()

    let resolveGroup!: (value: unknown) => void
    f.group.operateSysNotify.mockImplementationOnce(() => new Promise((resolve) => { resolveGroup = resolve }))
    const groupAccept = bridge.resolveRequest(group.id, 'accept')
    const groupOppositeAction = bridge.resolveRequest(group.id, 'reject')
    expect(f.group.operateSysNotify).toHaveBeenCalledOnce()
    resolveGroup({ result: 0, errMsg: '' })
    await expect(groupAccept).resolves.toMatchObject({ status: 'accepted' })
    await expect(groupOppositeAction).rejects.toThrow('different action')
    expect(f.group.operateSysNotify).toHaveBeenCalledOnce()

    f.group.operateSysNotify.mockRejectedValueOnce(new Error('temporary native failure'))
      .mockResolvedValueOnce({ result: 0, errMsg: '' })
    await expect(bridge.resolveRequest(retryGroup.id, 'accept')).rejects.toThrow('native request rejected')
    await expect(bridge.resolveRequest(retryGroup.id, 'accept')).resolves.toMatchObject({ status: 'accepted' })
    expect(f.group.operateSysNotify).toHaveBeenCalledTimes(3)
  })

  it('reconciles friend snapshots and publishes resolved group requests', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [
      { friendUid: 'first', reqTime: '1', isInitiator: false, isDecide: false },
      { friendUid: 'stale', reqTime: '2', isInitiator: false, isDecide: false },
    ] })
    f.group.getSingleScreenNotifies.mockImplementation(async (doubt) => (
      doubt ? { notifies: [] } : { notifies: [
        { seq: '3', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'accepted-joiner' } },
        { seq: '4', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'rejected-joiner' } },
        { seq: '5', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'ignored-joiner' } },
      ] }
    ))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getRequests()
    const events = bridge.subscribe()[Symbol.asyncIterator]()

    f.emitBuddyRequests([{ friendUid: 'first', reqTime: '1', isInitiator: false, isDecide: true, isAgreed: true }])
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'request', request: { requester: { id: 'first' }, status: 'accepted' } },
    })
    expect((await bridge.getRequests('friend')).requests).toMatchObject([
      { requester: { id: 'first' }, status: 'accepted' },
    ])

    f.emitGroupRequestUpdate(false, [{ seq: '3', type: 7, status: 2 }])
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'request', request: { requester: { id: 'accepted-joiner' }, status: 'accepted' } },
    })
    f.emitGroupRequestUpdate(false, [{ seq: '4', type: 7, status: 3 }])
    await expect(events.next()).resolves.toMatchObject({
      value: { type: 'request', request: { requester: { id: 'rejected-joiner' }, status: 'rejected' } },
    })
    f.emitGroupRequestUpdate(false, [
      { seq: '5', type: 7, status: 4 },
      { seq: 'unknown-accepted', type: 7, status: 2 },
      { seq: 'unknown-rejected', type: 7, status: 3 },
    ])
    expect((await bridge.getRequests('group-join')).requests).toEqual([
      expect.objectContaining({ requester: { id: 'accepted-joiner' }, status: 'accepted' }),
      expect.objectContaining({ requester: { id: 'rejected-joiner' }, status: 'rejected' }),
    ])
    const received = await Promise.race([
      events.next(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 10)),
    ])
    expect(received).toBe('timeout')
  })

  it('loads the group snapshot after a friend-only request list', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [
      { friendUid: 'friend', reqTime: '1', isInitiator: false, isDecide: false },
    ] })
    f.group.getSingleScreenNotifies.mockImplementation(async (doubt) => (
      doubt ? { notifies: [] } : { notifies: [
        { seq: '2', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'joiner' } },
      ] }
    ))
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await bridge.getRequests('friend')
    expect(f.buddy.getBuddyReq).toHaveBeenCalledOnce()
    expect(f.group.getSingleScreenNotifies).not.toHaveBeenCalled()
    await expect(bridge.getRequests('group-join')).resolves.toMatchObject({
      requests: [{ kind: 'group-join', group: { id: '123' } }],
    })
    expect(f.group.getSingleScreenNotifies).toHaveBeenCalledTimes(2)
  })

  it('loads the friend snapshot after a group-only request list', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [
      { friendUid: 'friend', reqTime: '1', isInitiator: false, isDecide: false },
    ] })
    f.group.getSingleScreenNotifies.mockImplementation(async (doubt) => (
      doubt ? { notifies: [] } : { notifies: [
        { seq: '2', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'joiner' } },
      ] }
    ))
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    await bridge.getRequests('group-join')
    expect(f.group.getSingleScreenNotifies).toHaveBeenCalledTimes(2)
    expect(f.buddy.getBuddyReq).not.toHaveBeenCalled()
    await expect(bridge.getRequests('friend')).resolves.toMatchObject({
      requests: [{ kind: 'friend', requester: { id: 'friend' } }],
    })
    expect(f.buddy.getBuddyReq).toHaveBeenCalledOnce()
  })

  it('reports unavailable request APIs without using message paths', async () => {
    const f = fixture()
    delete (f.buddy as { getBuddyReq?: unknown }).getBuddyReq
    delete (f.group as { getSingleScreenNotifies?: unknown }).getSingleScreenNotifies
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await expect(bridge.getRequests()).rejects.toThrow('request API is unavailable')
  })

  it('revokes active call media on detach and account switch without logging the call ID', async () => {
    const f = fixture()
    const revokeCallLeases = vi.fn()
    const bridge = new QQKernelBridge({ mediaGateway: {
      issueLease: vi.fn(), revokeCallLeases,
    } })
    const events = bridge.subscribe()[Symbol.asyncIterator]()
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
    const emitIncoming = (suffix: string) => f.emitAVSDK('OnInviteActionToAVSDK', {
      relation_id: '1715311957', invite_type: 1, from_uid: 'uid-1715311957',
    }, 0, `native-${suffix}-must-not-log`)
    try {
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      emitIncoming('detach')
      const detached = await nextCallSignal(events)
      bridge.detach()
      expect(revokeCallLeases).toHaveBeenCalledTimes(1)
      expect(revokeCallLeases).toHaveBeenLastCalledWith(detached.callId)

      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      emitIncoming('switch')
      const switched = await nextCallSignal(events)
      bridge.attach(f.kernel, f.session, { selfUin: '20000', selfUid: 'self-2', userPath: '/tmp' })
      expect(revokeCallLeases).toHaveBeenCalledTimes(2)
      expect(revokeCallLeases).toHaveBeenLastCalledWith(switched.callId)
      expect(consoleLog.mock.calls.map(([message]) => String(message)).join('\n')).not.toContain('native-')
    } finally {
      bridge.detach()
    }
  })

  it('emits upstream read events when QQ clears unread counts while suppressing local markRead echoes', async () => {
    const f = fixture()
    let recentHandlers: Record<string, (...args: unknown[]) => unknown> = {}
    class MockRecentListener {
      handlers: typeof recentHandlers
      constructor(handlers: typeof recentHandlers) { this.handlers = handlers }
    }
    ;(f.kernel as Record<string, unknown>).NodeIKernelRecentContactListener = MockRecentListener
    ;(f.recent as Record<string, unknown>).addKernelRecentContactListener = vi.fn(
      (listener: { handlers?: typeof recentHandlers }) => {
        recentHandlers = listener.handlers ?? listener as unknown as typeof recentHandlers
        return 'recent-listener'
      },
    )
    const bridge = new QQKernelBridge()
    const events: QQEvent[] = []
    const iterator = bridge.subscribe()[Symbol.asyncIterator]()
    const draining = (async () => {
      for (let i = 0; i < 5; i++) {
        const next = await iterator.next()
        if (next.done) break
        events.push(next.value)
      }
    })()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    // 1) 收到一条外部消息，然后外部 QQ 端将其未读数归零 -> 应推送 read 事件。
    f.emitReceived([{
      ...f.message,
      msgId: 'm-ext-1',
      msgSeq: '101',
      sendType: 0,
      senderUid: 'uid-1715311957',
      senderUin: '1715311957',
      peerUid: 'uid-1715311957',
      peerUin: '1715311957',
      elements: [{ elementType: 1, elementId: 'e1', textElement: { content: 'hi', atType: 0, atUid: '', atTinyId: '', atNtUid: '' } }],
    }])
    await vi.waitFor(() => expect(events.some((event) => event.type === 'message' && event.message.id === 'm-ext-1')).toBe(true))
    recentHandlers.onRecentContactListChanged?.({
      changedList: [{
        chatType: 1, peerUid: 'uid-1715311957', peerUin: '1715311957', peerName: 'xuuuuan',
        msgId: 'm-ext-1', msgSeq: '101', msgTime: '1700000001', unreadCnt: '0',
      }],
    })
    await vi.waitFor(() => expect(events.some((event) => event.type === 'read' && event.upToMessageId === 'm-ext-1')).toBe(true))

    // 2) 收到第二条消息，由 Crossgram 调 markRead() -> QQNT 随后回推 unreadCnt=0 应被抑制，不重复冒充外部已读。
    f.emitReceived([{
      ...f.message,
      msgId: 'm-local-2',
      msgSeq: '102',
      sendType: 0,
      senderUid: 'uid-1715311957',
      senderUin: '1715311957',
      peerUid: 'uid-1715311957',
      peerUin: '1715311957',
      elements: [{ elementType: 1, elementId: 'e2', textElement: { content: 'hi2', atType: 0, atUid: '', atTinyId: '', atNtUid: '' } }],
    }])
    await vi.waitFor(() => expect(events.some((event) => event.type === 'message' && event.message.id === 'm-local-2')).toBe(true))
    await bridge.markRead({
      id: 'uid-1715311957', kind: 'direct', title: 'xuuuuan',
      peerUid: 'uid-1715311957', peerUin: '1715311957', chatType: 1,
    }, 'm-local-2')
    recentHandlers.onRecentContactListChanged?.({
      changedList: [{
        chatType: 1, peerUid: 'uid-1715311957', peerUin: '1715311957', peerName: 'xuuuuan',
        msgId: 'm-local-2', msgSeq: '102', msgTime: '1700000002', unreadCnt: '0',
      }],
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(events.filter((event) => event.type === 'read')).toHaveLength(1)

    // 3) 再来第三条消息后应解除抑制，外部 QQ 读完立即推送新的 read 事件。
    f.emitReceived([{
      ...f.message,
      msgId: 'm-ext-3',
      msgSeq: '103',
      sendType: 0,
      senderUid: 'uid-1715311957',
      senderUin: '1715311957',
      peerUid: 'uid-1715311957',
      peerUin: '1715311957',
      elements: [{ elementType: 1, elementId: 'e3', textElement: { content: 'hi3', atType: 0, atUid: '', atTinyId: '', atNtUid: '' } }],
    }])
    await vi.waitFor(() => expect(events.some((event) => event.type === 'message' && event.message.id === 'm-ext-3')).toBe(true))
    recentHandlers.onRecentContactListChangedVer2?.({
      changedRecentContactLists: [{
        changedList: [{
          chatType: 1, peerUid: 'uid-1715311957', peerUin: '1715311957', peerName: 'xuuuuan',
          msgId: 'm-ext-3', msgSeq: '103', msgTime: '1700000003', unreadCnt: '0',
        }],
      }],
    })
    await vi.waitFor(() => expect(events.filter((event) => event.type === 'read')).toHaveLength(2))
    expect(events.filter((event) => event.type === 'read')[1]).toMatchObject({
      type: 'read',
      conversation: { id: 'uid-1715311957', unreadCount: 0 },
      upToMessageId: 'm-ext-3',
      unreadCount: 0,
    })
    bridge.detach()
    await draining.catch(() => {})
  })

  it('maps QQ @all text elements (atType=1) to mention-all entities', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    const received: QQEvent[] = []
    const iterator = bridge.subscribe()[Symbol.asyncIterator]()
    const draining = (async () => {
      const next = await iterator.next()
      if (!next.done) received.push(next.value)
    })()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    f.emitReceived([{
      ...f.message,
      msgId: 'm-at-all',
      msgSeq: '201',
      chatType: 2,
      sendType: 0,
      senderUid: 'alice',
      senderUin: '20001',
      peerUid: '1002974327',
      peerUin: '1002974327',
      peerName: 'Test Group',
      elements: [
        { elementType: 1, elementId: 'e1', textElement: { content: '@全体成员', atType: 1, atUid: '0', atTinyId: '', atNtUid: '' } },
        { elementType: 1, elementId: 'e2', textElement: { content: ' 开会了', atType: 0, atUid: '', atTinyId: '', atNtUid: '' } },
      ],
    }])
    await draining
    expect(received[0]).toMatchObject({
      type: 'message',
      message: {
        id: 'm-at-all',
        parts: [
          { type: 'text', text: '@全体成员', entities: [{ type: 'mention-all', offset: 0, length: 5 }] },
          { type: 'text', text: ' 开会了' },
        ],
      },
    })
    bridge.detach()
  })

  it('caches remote favorite sticker digests across sends and restarts for zero-download fast-upload', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-fav-digest-cache-'))
    const digestDir = join(directory, 'digest')
    tempPaths.push(directory)
    const gifBytes = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x00, 0x18, 0x00,
      0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x2c,
      0x00, 0x00, 0x00, 0x00, 0x20, 0x00, 0x18, 0x00, 0x00, 0x02,
      0x02, 0x44, 0x01, 0x00, 0x3b,
    ])
    const expectedMd5 = createHash('md5').update(gifBytes).digest('hex')
    const expectedSha1 = createHash('sha1').update(gifBytes).digest('hex')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(gifBytes, {
      status: 200,
      headers: { 'content-type': 'image/gif', 'content-length': String(gifBytes.length) },
    }))
    // 模拟命中秒传：不消费 lazyUploadSource，从而零下载、零读盘。
    f.imageUpload.mockImplementation(async (_chat, _peer, _self, spec) => ({
      fileUuid: `fast-${spec.md5}`, ipv4s: [], msgInfo: Buffer.from('msg-info'), msgInfoBodies: [],
    }))

    const bridge = new QQKernelBridge({ favoriteStickerDigestCacheDir: digestDir })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })

    const sticker = (): Extract<QQStickerReference, { kind: 'favorite' }> => ({
      kind: 'favorite',
      resId: `${expectedMd5}.gif`,
      md5: expectedMd5,
      name: `${expectedMd5}.gif`,
      url: 'https://p.qpic.cn/favorite/cached-test.gif',
      animated: true,
    })

    await bridge.send({ conversationId: '1002974327', sticker: sticker() }, Readable.from([]))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(f.imageUpload).toHaveBeenNthCalledWith(1, 2, '1002974327', '10000', expect.objectContaining({
      size: gifBytes.length,
      md5: expectedMd5,
      sha1: expectedSha1,
      width: 32,
      height: 24,
      picType: 2000,
      picSubType: 1,
    }), expect.any(Object))

    // 第二次发送直接命中内存摘要缓存，不触发任何网络拉取。
    await bridge.send({ conversationId: '1002974327', sticker: sticker() }, Readable.from([]))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(f.imageUpload).toHaveBeenCalledTimes(2)
    bridge.detach()

    // 重启并重新挂载同一个摘要缓存目录，仍零下载命中秒传。
    const restarted = new QQKernelBridge({ favoriteStickerDigestCacheDir: digestDir })
    restarted.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
    await restarted.send({ conversationId: '1002974327', sticker: sticker() }, Readable.from([]))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(f.imageUpload).toHaveBeenCalledTimes(3)
    restarted.detach()
  })

  it('passively warms favorite sticker digest on full openSticker reads without poisoning on aborted reads', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-fav-passive-warm-'))
    tempPaths.push(directory)
    const pngBytes = completePng(48, 36, 4096)
    const md5 = createHash('md5').update(pngBytes).digest('hex')
    const sha1 = createHash('sha1').update(pngBytes).digest('hex')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(pngBytes.subarray(0, 64))
        controller.enqueue(pngBytes.subarray(64, 2048))
        controller.enqueue(pngBytes.subarray(2048))
        controller.close()
      },
    }), {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': String(pngBytes.length) },
    }))
    f.imageUpload.mockImplementation(async (_chat, _peer, _self, spec) => ({
      fileUuid: `fast-${spec.md5}`, ipv4s: [], msgInfo: Buffer.from('msg-info'), msgInfoBodies: [],
    }))

    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
    const makeRef = (): Extract<QQStickerReference, { kind: 'favorite' }> => ({
      kind: 'favorite', resId: md5, md5, name: `${md5}.png`,
      url: 'https://p.qpic.cn/favorite/warm.png', animated: false,
    })

    // 中途截断的读取（模拟客户端 Range 预读）不得写入错误摘要。
    const partial = await bridge.openSticker(makeRef())
    for await (const _chunk of partial.stream) {
      break
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 完整读取到 EOF 后自动预热摘要缓存。
    const full = await bridge.openSticker(makeRef())
    const chunks: Buffer[] = []
    for await (const chunk of full.stream) chunks.push(Buffer.from(chunk))
    expect(Buffer.concat(chunks)).toEqual(pngBytes)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // 随后的首次发送直接复用刚预热的摘要，零额外拉取。
    await bridge.send({ conversationId: '1002974327', sticker: makeRef() }, Readable.from([]))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(f.imageUpload).toHaveBeenCalledWith(2, '1002974327', '10000', expect.objectContaining({
      size: pngBytes.length, md5, sha1, width: 48, height: 36, picType: 1001, picSubType: 1,
    }), expect.any(Object))
    bridge.detach()
  })

  it('reuses bounded local favorite sticker file cache on Highway misses and evicts LRU entries', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-fav-file-cache-'))
    const fileCacheDir = join(directory, 'files')
    tempPaths.push(directory)
    const firstBytes = completePng(16, 16, 128)
    const secondBytes = completePng(20, 20, 128)
    const firstMd5 = createHash('md5').update(firstBytes).digest('hex')
    const secondMd5 = createHash('md5').update(secondBytes).digest('hex')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const target = String(input)
      const bytes = target.includes('first') ? firstBytes : secondBytes
      return new Response(bytes, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': String(bytes.length) },
      })
    })
    // 默认 f.imageUpload 会遍历消费 source，正好模拟未命中秒传走 Highway 上传。

    const bridge = new QQKernelBridge({
      favoriteStickerFileCacheDir: fileCacheDir,
      favoriteStickerFileCacheMaxBytes: firstBytes.length + 32,
    })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })

    const firstRef = (): Extract<QQStickerReference, { kind: 'favorite' }> => ({
      kind: 'favorite', resId: firstMd5, md5: firstMd5, name: 'first.png',
      url: 'https://p.qpic.cn/favorite/first.png', animated: false,
    })
    const secondRef = (): Extract<QQStickerReference, { kind: 'favorite' }> => ({
      kind: 'favorite', resId: secondMd5, md5: secondMd5, name: 'second.png',
      url: 'https://p.qpic.cn/favorite/second.png', animated: false,
    })

    await bridge.send({ conversationId: '1002974327', sticker: firstRef() }, Readable.from([]))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(f.sentBodies.at(-1)).toEqual(firstBytes)

    // 再次发送走 Highway 消费流，以及 openSticker，均直接命中本地文件缓存，零远端拉取。
    await bridge.send({ conversationId: '1002974327', sticker: firstRef() }, Readable.from([]))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(f.sentBodies.at(-1)).toEqual(firstBytes)
    const opened = await bridge.openSticker(firstRef())
    const readChunks: Buffer[] = []
    for await (const chunk of opened.stream) readChunks.push(Buffer.from(chunk))
    expect(Buffer.concat(readChunks)).toEqual(firstBytes)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 写入第二张超出容量上限的收藏表情，应淘汰较早的 firstMd5 缓存文件。
    await bridge.send({ conversationId: '1002974327', sticker: secondRef() }, Readable.from([]))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const remaining = (await readdir(fileCacheDir)).filter((name) => name.endsWith('.cache'))
    expect(remaining).toEqual([`${secondMd5}.cache`])
    bridge.detach()
  })

  it('refreshes stale cached favorite sticker digest and retries when remote bytes change on Highway miss', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-fav-stale-digest-'))
    const digestDir = join(directory, 'digest')
    tempPaths.push(directory)
    const oldBytes = completePng(10, 10, 16)
    const newBytes = completePng(30, 20, 64)
    const oldMd5 = createHash('md5').update(oldBytes).digest('hex')
    const oldSha1 = createHash('sha1').update(oldBytes).digest('hex')
    const newMd5 = createHash('md5').update(newBytes).digest('hex')
    const newSha1 = createHash('sha1').update(newBytes).digest('hex')
    await mkdir(digestDir, { recursive: true })
    await writeFile(join(digestDir, '10000.json'), JSON.stringify({
      version: 1,
      entries: {
        [oldMd5]: { size: oldBytes.length, md5: oldMd5, sha1: oldSha1, width: 10, height: 10, mimeType: 'image/png' },
      },
    }))
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(newBytes, {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': String(newBytes.length) },
    }))

    const bridge = new QQKernelBridge({ favoriteStickerDigestCacheDir: digestDir })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })

    await bridge.send({
      conversationId: '1002974327',
      sticker: {
        kind: 'favorite', resId: oldMd5, md5: oldMd5, name: 'changing.png',
        url: 'https://p.qpic.cn/favorite/changing.png', animated: false,
      },
    }, Readable.from([]))

    // 首次带旧摘要未命中秒传、拉流发现远端内容变化，刷新摘要后重试并成功上传新字节。
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(f.imageUpload).toHaveBeenCalledTimes(2)
    expect(f.imageUpload).toHaveBeenNthCalledWith(1, 2, '1002974327', '10000', expect.objectContaining({
      size: oldBytes.length, md5: oldMd5, sha1: oldSha1,
    }), expect.any(Object))
    expect(f.imageUpload).toHaveBeenNthCalledWith(2, 2, '1002974327', '10000', expect.objectContaining({
      size: newBytes.length, md5: newMd5, sha1: newSha1, width: 30, height: 20,
    }), expect.any(Object))
    expect(f.sentBodies.at(-1)).toEqual(newBytes)
    bridge.detach()
  })

  it('single-flights concurrent cold remote favorite sticker downloads', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-fav-singleflight-'))
    const fileCacheDir = join(directory, 'files')
    tempPaths.push(directory)
    const bytes = completePng(24, 24, 32)
    const md5 = createHash('md5').update(bytes).digest('hex')
    let releaseFetch!: () => void
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await fetchGate
      return new Response(bytes, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': String(bytes.length) },
      })
    })
    f.imageUpload.mockImplementation(async (_chat, _peer, _self, spec) => ({
      fileUuid: `fast-${spec.md5}`, ipv4s: [], msgInfo: Buffer.from('msg-info'), msgInfoBodies: [],
    }))

    const bridge = new QQKernelBridge({ favoriteStickerFileCacheDir: fileCacheDir })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })

    const makeRef = (): Extract<QQStickerReference, { kind: 'favorite' }> => ({
      kind: 'favorite', resId: md5, md5, name: 'same.png',
      url: 'https://p.qpic.cn/favorite/same.png', animated: false,
    })
    const first = bridge.send({ conversationId: '1002974327', sticker: makeRef() }, Readable.from([]))
    const second = bridge.send({ conversationId: '1002974327', sticker: makeRef() }, Readable.from([]))
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    releaseFetch()
    await Promise.all([first, second])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(f.imageUpload).toHaveBeenCalledTimes(2)
    bridge.detach()
  })

  it('forwards optional picSubType and MIME-derived picType in prepareMediaUpload and validates invalid values', async () => {
    const f = fixture()
    const prepareSpy = vi.spyOn(QQPacketClient.prototype, 'prepareImageUpload').mockResolvedValue({
      upload: { fileUuid: 'prepared-uuid', ipv4s: [], msgInfo: Buffer.from('info'), msgInfoBodies: [] },
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })

    const plan = await bridge.prepareMediaUpload('1002974327', {
      kind: 'image',
      name: 'sticker.bin',
      mimeType: 'image/gif',
      size: 123,
      md5: '00'.repeat(16),
      sha1: '11'.repeat(20),
      width: 64,
      height: 64,
      picSubType: 1,
    })
    expect(plan.prepared).toMatchObject({ kind: 'image', fileUuid: 'prepared-uuid' })
    expect(prepareSpy).toHaveBeenCalledWith(2, '1002974327', expect.objectContaining({
      picType: 2000,
      picSubType: 1,
    }))

    await expect(bridge.prepareMediaUpload('1002974327', {
      kind: 'image',
      name: 'bad.png',
      size: 10,
      md5: '00'.repeat(16),
      sha1: '11'.repeat(20),
      picSubType: -1,
    })).rejects.toThrow('picSubType must be a non-negative integer')
    bridge.detach()
  })

  it('throttles duplicate onMsgInfoListUpdate log storms while still logging and dispatching real edits', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const events: QQEvent[] = []
    const iterator = bridge.subscribe()[Symbol.asyncIterator]()
    const draining = (async () => {
      while (true) {
        const next = await iterator.next()
        if (next.done) break
        events.push(next.value)
      }
    })()

    const initial: MsgRecord = {
      ...f.message,
      msgId: 'storm-msg-1',
      msgSeq: '9001',
      chatType: 2,
      peerUid: '1002974327',
      peerUin: '1002974327',
      peerName: 'Test Group',
      senderUid: 'u_noisy',
      senderUin: '20002',
      sendNickName: 'Noisy',
      sendType: 0,
      sendStatus: 2,
      elements: [{ elementType: 1, elementId: 'e1', textElement: { content: 'hello' } }],
    }
    await f.emitMessages([initial])
    await vi.waitFor(() => expect(events).toHaveLength(1))

    let fakeNow = 1_800_000_000_000
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    for (let index = 0; index < 20; index++) {
      f.emitMessages([initial])
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const duplicateLines = logSpy.mock.calls.map(([line]) => String(line))
    expect(duplicateLines.filter((line) => line.includes('native callback'))).toHaveLength(0)
    expect(duplicateLines.filter((line) => line.includes('native message batch'))).toHaveLength(0)
    expect(duplicateLines.filter((line) => line.includes('native message event'))).toHaveLength(0)
    expect(duplicateLines.filter((line) => line.includes('native message duplicate suppressed'))).toEqual([
      expect.stringContaining('source=onMsgInfoListUpdate count=1 latestId=storm-msg-1'),
    ])
    expect(events).toHaveLength(1)

    // 跨过 60 秒限流窗口后，汇总输出期间被静默的重复次数。
    fakeNow += 60_001
    f.emitMessages([initial])
    await new Promise((resolve) => setTimeout(resolve, 20))
    dateNowSpy.mockRestore()
    const afterWindowLines = logSpy.mock.calls.map(([line]) => String(line))
    expect(afterWindowLines.filter((line) => line.includes('native message duplicate suppressed'))).toEqual([
      expect.stringContaining('source=onMsgInfoListUpdate count=1 latestId=storm-msg-1'),
      expect.stringContaining('source=onMsgInfoListUpdate count=20 latestId=storm-msg-1'),
    ])

    // 当 onMsgInfoListUpdate 携带真正的变化（例如 msgSeq 补全 / 表情回应变更）时，照常记录并派发事件。
    logSpy.mockClear()
    await f.emitMessages([{
      ...initial,
      msgSeq: '9002',
    }])
    await vi.waitFor(() => expect(events).toHaveLength(2))
    expect(events[1]).toMatchObject({ type: 'message-edit', message: { id: 'storm-msg-1', msgSeq: '9002' } })
    const editLines = logSpy.mock.calls.map(([line]) => String(line))
    expect(editLines.some((line) => line.includes('native message event source=onMsgInfoListUpdate id=storm-msg-1'))).toBe(true)

    logSpy.mockClear()
    await f.emitMessages([{
      ...initial,
      msgSeq: '9002',
      emojiLikesList: [{ emojiId: '76', emojiType: '1', likesCnt: '1', isClicked: true }],
    }])
    await vi.waitFor(() => expect(events).toHaveLength(3))
    expect(events[2]).toMatchObject({ type: 'message-reactions', target: { messageId: 'storm-msg-1' } })
    const reactionLines = logSpy.mock.calls.map(([line]) => String(line))
    expect(reactionLines.some((line) => line.includes('native message event source=onMsgInfoListUpdate id=storm-msg-1'))).toBe(true)

    bridge.detach()
    await iterator.return?.()
    await draining.catch(() => {})
  })
})

describe('QQBridgeServer', () => {
  let server: QQBridgeServer | undefined
  const tempPaths: string[] = []
  afterEach(async () => {
    await server?.stop()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await Promise.all(tempPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
  })

  it('accepts group invites over the HTTP API', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()

    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/group-invites/accept`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ groupCode: '123456789', msgSeq: '1791449541900000' }),
    })
    expect(response.status).toBe(200)
    expect(f.group.operateSysNotify).toHaveBeenCalledWith(false, {
      operateType: 1,
      targetMsg: { seq: '1791449541900000', type: 1, groupCode: '123456789', postscript: ' ' },
    })
  })

  it('serves the reactions catalog over HTTP while a native catalog step is stuck', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-reaction-http-hang-'))
    tempPaths.push(root)
    const resourceRoot = join(root, 'global', 'nt_data', 'Emoji', 'emoji-resource')
    await Promise.all([
      mkdir(join(resourceRoot, 'sysface_res', 'static'), { recursive: true }),
      mkdir(join(resourceRoot, 'sysface_res', 'apng'), { recursive: true }),
      mkdir(join(resourceRoot, 'emoji_res'), { recursive: true }),
    ])
    await Promise.all([
      writeFile(join(resourceRoot, 'face_config.json'), JSON.stringify({
        emoji: [{ QSid: '😊', QCid: '128522', AQLid: '0', QDes: '/嘿嘿' }], sysface: [],
      })),
      writeFile(join(resourceRoot, 'emoji_res', 'emoji_000.png'), pngWithSize(56, 56)),
    ])
    const f = fixture()
    const bridge = new QQKernelBridge({ reactionNativeStepTimeoutMs: 25, reactionCatalogLoadTimeoutMs: 2_000 })
    vi.spyOn(bridge as any, 'packetClientForSession').mockReturnValue({
      getSysFaces: () => new Promise(() => {}), getSysFace: async () => undefined,
    })
    ;(f.session as any).getBaseEmojiService = () => ({
      fetchFullSysEmojis: () => new Promise(() => {}),
    })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: join(root, 'account') })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()

    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/reactions/catalog`)
    expect(response.status, await response.clone().text()).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      available: [{ key: '2:128522', title: '嘿嘿' }],
      maxSelected: 20,
    })
  })

  it('serves a remotely downloaded QQ voice as media instead of a text fallback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qqnt-voice-http-'))
    tempPaths.push(root)
    const wav = join(root, 'voice.wav')
    const silk = join(root, 'voice.silk')
    await execFileAsync('ffmpeg', ['-nostdin', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '0.04', wav])
    await encodePtt(wav, silk)
    const f = fixture()
    f.message.elements = [{ elementType: 4, elementId: 'remote-http-voice', pttElement: {
      duration: 1, fileName: 'voice.silk', filePath: '', fileUuid: 'voice-uuid',
      fileSize: String((await stat(silk)).size),
    } }]
    f.msg.downloadRichMedia = vi.fn((request) => {
      queueMicrotask(() => void copyFile(silk, request.filePath))
    })
    const bridge = new QQKernelBridge({ tempPath: join(root, 'cache-root') })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: root })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()

    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/v1/conversations/uid-1715311957/history`,
    )
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      messages: [{ parts: [{ type: 'media', media: {
        voice: true, mimeType: 'audio/ogg', duration: 1,
      } }] }],
    })
  })

  it('serves a QQ group announcement share as readable text over HTTP', async () => {
    const f = fixture()
    f.message.elements = [{ elementType: 10, elementId: 'announcement', arkElement: {
      bytesData: JSON.stringify({
        app: 'com.tencent.mannounce', prompt: '[群公告]',
        meta: { mannounce: {
          encode: 1, title: Buffer.from('群公告').toString('base64'),
          text: Buffer.from('今晚维护，暂停开团').toString('base64'),
        } },
      }),
    } }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()

    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/v1/conversations/uid-1715311957/history`,
    )
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      messages: [{ parts: [{ type: 'text', text: '[群公告]\n今晚维护，暂停开团' }] }],
    })
  })

  it('exposes a poke burst through the authenticated HTTP API', async () => {
    const f = fixture()
    const calls: Array<{ chatType: number, peer: string, targetUin: string }> = []
    f.poke.mockImplementation(async (chatType, peer, targetUin) => {
      calls.push({ chatType, peer, targetUin })
    })
    const notice: MsgRecord = {
      ...f.message, msgId: 'http-poke', msgSeq: '77', chatType: 2, sendStatus: 2, sendType: 1,
      peerUid: '1058754719', peerUin: '1058754719', peerName: 'Test Group',
      msgTime: String(Math.floor(Date.now() / 1000)),
      elements: [{ elementType: 6, elementId: 'poke', faceElement: {
        faceIndex: 0, faceType: 5, spokeSummary: '你戳了戳Bob',
      } }],
    }
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [notice] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const pokeUrl = `http://127.0.0.1:${server.address().port}/v1/conversations/1058754719/pokes`

    const rejected = await fetch(pokeUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 'uid-1715311957', count: 99 }),
    })
    expect(rejected.status).toBe(400)
    const missingTarget = await fetch(pokeUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    })
    expect(missingTarget.status).toBe(400)
    expect(calls).toEqual([])

    const response = await fetch(pokeUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 'uid-1715311957', count: 2 }),
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      count: 2,
      message: { id: 'http-poke', serviceAction: { type: 'custom', text: '你戳了戳Bob' } },
    })
    expect(calls).toHaveLength(2)
  })

  it('exposes native voice transcription through the authenticated HTTP API', async () => {
    const f = fixture()
    f.message.elements = [{ elementType: 4, elementId: 'voice-http', pttElement: {
      duration: 1, fileName: 'voice.silk', filePath: '', fileSize: '8', text: 'HTTP 识别结果',
    } }]
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0, token: 'voice-token' })
    await server.start()

    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/messages/voice/transcribe`, {
      method: 'POST',
      headers: { authorization: 'Bearer voice-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        messageId: f.message.msgId, elementId: 'voice-http', chatType: 1,
        peerUid: f.message.peerUid, kind: 'voice', fileName: 'voice.ogg',
      }),
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ transcript: 'HTTP 识别结果' })
    expect(f.msg.translatePtt2Text).not.toHaveBeenCalled()
  })

  it('preserves a forward origin through HTTP and the native observer callback', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.getDialogs()
    const optimistic = {
      ...f.message, msgId: 'http-forwarded', msgTime: String(Math.floor(Date.now() / 1000)),
      msgSeq: '463083', sendStatus: 1,
      elements: [{ elementType: 1, elementId: 'forwarded-text', textElement: { content: 'forwarded' } }],
    }
    const confirmed = { ...optimistic, msgSeq: '463084', sendStatus: 2 }
    f.msg.getLatestDbMsgs
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [optimistic, f.message] })
      .mockResolvedValueOnce({ result: 0, errMsg: '', msgList: [confirmed, f.message] })
    f.msg.forwardMsg.mockImplementationOnce(async () => {
      await f.emitSent(optimistic)
      return { result: 0, errMsg: '', detailErr: new Map() }
    })
    const event = bridge.subscribe()[Symbol.asyncIterator]().next()
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()

    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/messages/forward`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        from: 'uid-1715311957', to: 'uid-1715311957', messageIds: ['m1'], merged: false,
        originRequestId: 'http-forward-origin',
      }),
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      messages: [{ id: 'http-forwarded', originRequestId: 'http-forward-origin' }],
    })
    await expect(event).resolves.toMatchObject({ value: {
      type: 'message', message: { id: 'http-forwarded', originRequestId: 'http-forward-origin' },
    } })
  })

  it('reuses QQ remote identities and streams only new files through the flash slice protocol', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-flash-server-'))
    tempPaths.push(directory)
    const f = fixture()
    f.flashPrepareUpload
      .mockResolvedValueOnce({ fileId: 'remote-id', uploadTime: 1, expireLeftTime: 2 })
      .mockResolvedValueOnce({ fileId: 'preflight-id', uploadTime: 2, expireLeftTime: 3 })
      .mockResolvedValueOnce({ rkey: 'slice-rkey', fileId: 'upload-id', uploadTime: 3, expireLeftTime: 4 })
    const uploaded: Array<{ name: string, body: Buffer, state: Buffer[] }> = []
    f.flashUploadFile.mockImplementation(async (file, _prepared, source, state) => {
      const chunks: Buffer[] = []
      for await (const chunk of source) chunks.push(Buffer.from(chunk))
      uploaded.push({ name: file.name, body: Buffer.concat(chunks), state: state.map(Buffer.from) })
    })
    const bridge = new QQKernelBridge({ tempPath: directory })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const manifest = {
      name: 'Telegram files', framing: 'length-prefixed-v1',
      files: [{
        source: 'qq-media', name: 'cached-qq.bin', size: 4,
        locator: {
          messageId: 'm1', elementId: 'e1', chatType: 1, peerUid: 'friend',
          kind: 'file', fileName: 'cached-qq.bin', fileSize: '4',
          filePath: 'Z:\\QQ\\cache\\does-not-need-to-exist.bin',
          md5: '11'.repeat(16), sha: '22'.repeat(20),
        },
      }, {
        source: 'uploaded', name: 'preflight.bin', size: 6,
        md5: '33'.repeat(16), sha1: '44'.repeat(20),
      }, { source: 'upload', name: 'alpha.txt', size: 5 }],
    }

    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/flash-transfers`, {
      method: 'POST',
      headers: {
        'x-qqnt-flash-manifest': Buffer.from(JSON.stringify(manifest)).toString('base64url'),
      },
      body: framedUpload(Buffer.from('alpha')),
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      fileSetId: 'fileset-1', shareLink: 'https://qfile.qq.com/q/share-code', expiresAt: 2_000_000_000_000,
    })
    expect(f.flashApplyFileset).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Telegram files',
      uploader: { uin: '10000', uid: 'self', nickname: 'Self' },
      files: [
        expect.objectContaining({ name: 'cached-qq.bin', size: 4, md5: '11'.repeat(16), sha1: '22'.repeat(20) }),
        expect.objectContaining({ name: 'preflight.bin', size: 6, md5: '33'.repeat(16), sha1: '44'.repeat(20) }),
        expect.objectContaining({
          name: 'alpha.txt', size: 5,
          md5: createHash('md5').update('alpha').digest('hex'),
          sha1: createHash('sha1').update('alpha').digest('hex'),
        }),
      ],
    }))
    expect(f.flashCommitFiles).toHaveBeenCalledTimes(1)
    expect(f.flashCompleteFileset).toHaveBeenCalledTimes(1)
    expect(f.flashPrepareUpload).toHaveBeenCalledTimes(3)
    expect(uploaded).toEqual([{
      name: 'alpha.txt', body: Buffer.from('alpha'),
      state: [createHash('sha1').update('alpha').digest()],
    }])
    expect(f.flashApplyUpload).toHaveBeenCalledTimes(3)
    expect(f.flashSetReady).toHaveBeenCalledTimes(1)
    expect(f.flashCommitFiles.mock.invocationCallOrder[0]).toBeLessThan(f.flashCompleteFileset.mock.invocationCallOrder[0]!)
    expect(f.flashCompleteFileset.mock.invocationCallOrder[0]).toBeLessThan(f.flashPrepareUpload.mock.invocationCallOrder[0]!)
    expect(f.flashApplyUpload.mock.invocationCallOrder.at(-1)).toBeLessThan(f.flashSetReady.mock.invocationCallOrder[0]!)
  })

  it('advertises protocol flash support and never downloads a QQ remote cache miss', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-flash-protocol-'))
    tempPaths.push(directory)
    const f = fixture()
    f.flashPrepareUpload.mockResolvedValue({
      rkey: 'remote-content-not-found', fileId: 'new-id', uploadTime: 1, expireLeftTime: 2,
    })
    const bridge = new QQKernelBridge({ tempPath: directory })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`

    await expect(fetch(`${base}/status`).then((response) => response.json())).resolves.toMatchObject({
      protocolVersion: 37, ready: true, flashTransferSupported: true,
    })
    const manifest = {
      name: 'remote reuse', framing: 'length-prefixed-v1',
      files: [{
        source: 'qq-media', name: 'remote.bin', size: 5,
        locator: {
          messageId: 'm1', elementId: 'e1', chatType: 1, peerUid: 'friend',
          kind: 'file', fileName: 'remote.bin', fileSize: '5',
          filePath: 'Z:\\QQ\\cache\\remote.bin', md5: '11'.repeat(16), sha: '22'.repeat(20),
        },
      }],
    }
    const response = await fetch(`${base}/flash-transfers`, {
      method: 'POST',
      headers: {
        'x-qqnt-flash-manifest': Buffer.from(JSON.stringify(manifest)).toString('base64url'),
      },
      body: Buffer.alloc(0),
    })

    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toEqual({
      error: 'QQ remote media cannot be reused without downloading it: remote.bin',
    })
    expect(f.flashUploadFile).not.toHaveBeenCalled()
  })

  it('recovers group requests over HTTP after a partial callback timeout and stops at zero', async () => {
    const f = fixture()
    let retry = false
    f.group.getSingleScreenNotifies.mockImplementation(async (doubt, startSeq) => {
      if (retry || !doubt || startSeq === '') {
        queueMicrotask(() => f.emitGroupRequests(doubt, [{
          seq: startSeq || 'first', type: 7, status: 1,
          group: { groupCode: '123' }, user1: { uid: `${doubt}:${startSeq}` },
        }], startSeq === '' ? 'next' : (retry ? '0' : '')))
      }
      return { result: 0, errMsg: '' }
    })
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const endpoint = `http://127.0.0.1:${server.address().port}/v1/requests?kind=group-join`

    const failed = await fetch(endpoint)
    expect(failed.status).toBe(502)
    await expect(failed.json()).resolves.toEqual({
      error: expect.stringContaining('getSingleScreenNotifies listener timed out'),
    })
    retry = true
    f.group.getSingleScreenNotifies.mockClear()
    const recovered = await fetch(endpoint)
    expect(recovered.status).toBe(200)
    const page = await recovered.json() as { requests: Array<{ requester: { id: string } }> }
    expect(page.requests.map((request) => request.requester.id).sort()).toEqual([
      'false:', 'false:next', 'true:', 'true:next',
    ])
    expect(f.group.getSingleScreenNotifies.mock.calls).toEqual([
      [false, '', 100], [false, 'next', 100], [true, '', 100], [true, 'next', 100],
    ])
  })

  it('returns a non-success response when the initial native request getter fails', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ result: 1, errMsg: 'native unavailable' })
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()

    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/requests?kind=friend`)
    expect(response.status).toBe(502)
    expect((await response.json() as { error: string }).error).toContain('QQNT request refresh failed:')
  })

  it('rejects filtered friend request resolution over HTTP without approvalFriendRequest', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [] })
    f.buddy.getDoubtBuddyReq = vi.fn<NonNullable<KernelBuddyService['getDoubtBuddyReq']>>(async (reqId) => ({
      reqId, doubtList: [{ uid: 'filtered', reqTime: '1', nick: 'Filtered' }],
    }))
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1/requests`
    const page = await (await fetch(`${base}?kind=friend`)).json() as { requests: Array<{ id: string }> }

    const response = await fetch(`${base}/${encodeURIComponent(page.requests[0].id)}/resolve`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'accept' }),
    })
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: 'filtered QQ friend requests must be handled in the QQ client',
    })
    expect(f.buddy.approvalFriendRequest).not.toHaveBeenCalled()
  })

  it('maps rejected friend and group native resolutions to safe 502 responses', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [
      { friendUid: 'friend', reqTime: '1', isInitiator: false, isDecide: false },
    ] })
    f.group.getSingleScreenNotifies.mockImplementation(async (doubt) => (
      doubt ? { notifies: [] } : { notifies: [
        { seq: '2', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'joiner' } },
      ] }
    ))
    f.buddy.approvalFriendRequest.mockRejectedValue(new Error('friend native secret'))
    f.group.operateSysNotify.mockRejectedValue(new Error('group native secret'))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1/requests`
    const friend = await (await fetch(`${base}?kind=friend`)).json() as { requests: Array<{ id: string }> }
    const group = await (await fetch(`${base}?kind=group-join`)).json() as { requests: Array<{ id: string }> }
    for (const id of [friend.requests[0].id, group.requests[0].id]) {
      const response = await fetch(`${base}/${encodeURIComponent(id)}/resolve`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'accept' }),
      })
      expect(response.status).toBe(502)
      await expect(response.json()).resolves.toEqual({ error: 'QQNT request resolution failed' })
    }
  })

  it('maps native friend and group resolution errors to safe 502 responses', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [
      { friendUid: 'friend', reqTime: '1', isInitiator: false, isDecide: false },
    ] })
    f.group.getSingleScreenNotifies.mockImplementation(async (doubt) => (
      doubt ? { notifies: [] } : { notifies: [
        { seq: '2', type: 7, status: 1, group: { groupCode: '123' }, user1: { uid: 'joiner' } },
      ] }
    ))
    f.buddy.approvalFriendRequest.mockResolvedValue({ result: 1, errMsg: 'sensitive native detail' })
    f.group.operateSysNotify.mockResolvedValue({ result: 2, errMsg: 'sensitive native detail' })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1/requests`
    const friend = await (await fetch(`${base}?kind=friend`)).json() as { requests: Array<{ id: string }> }
    const group = await (await fetch(`${base}?kind=group-join`)).json() as { requests: Array<{ id: string }> }
    for (const id of [friend.requests[0].id, group.requests[0].id]) {
      const response = await fetch(`${base}/${encodeURIComponent(id)}/resolve`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'accept' }),
      })
      expect(response.status).toBe(502)
      await expect(response.json()).resolves.toEqual({ error: 'QQNT request resolution failed' })
    }
  })

  it('rejects an empty user ID before resolving a user', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const getUser = vi.spyOn(bridge, 'getUser')
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()

    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/users/`)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'user ID is required' })
    expect(getUser).not.toHaveBeenCalled()
  })

  it('resolves a UID-scoped QQNT avatar URL through the authenticated direct-url API', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    f.setAvatarUrl('uid-1715311957', 'https://thirdqq.qlogo.cn/avatar/http/140')
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    f.emitBuddyList([{ buddyList: [{
      uid: 'uid-1715311957', uin: '1715311957', nick: 'xuuuuan', remark: '', avatarUrl: '',
    }] }])
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`

    const resolvedResponse = await fetch(`${base}/conversations/resolve?kind=direct&id=1715311957`)
    expect(resolvedResponse.status).toBe(200)
    const resolved = await resolvedResponse.json() as {
      avatar: { locator: Record<string, unknown> }
    }
    expect(resolved.avatar.locator).toMatchObject({
      peerUid: 'uid-1715311957', avatarUrl: 'https://thirdqq.qlogo.cn/avatar/http/140',
    })
    expect(resolved.avatar.locator).not.toHaveProperty('avatarUin')
    expect(f.forceDownloadAvatar).not.toHaveBeenCalled()

    const userResponse = await fetch(`${base}/users/uid-1715311957`)
    expect(userResponse.status).toBe(200)
    await expect(userResponse.json()).resolves.toMatchObject({
      id: 'uid-1715311957', numericId: '1715311957',
      avatar: { locator: { avatarUrl: 'https://thirdqq.qlogo.cn/avatar/http/140' } },
    })

    const direct = await fetch(`${base}/files/direct-url`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(resolved.avatar.locator),
    })
    expect(direct.status).toBe(200)
    await expect(direct.json()).resolves.toEqual({
      url: 'https://thirdqq.qlogo.cn/avatar/http/140', expiresAt: Number.MAX_SAFE_INTEGER,
    })
  })

  it('issues media leases only to an authorized active call and fails closed otherwise', async () => {
    const f = fixture()
    const issueLease = vi.fn(({ callId }: { callId: string }) => ({
      version: 1, socketPath: '/run/qq-pulse/qqnt-media.sock', leaseId: 'a'.repeat(32), token: Buffer.alloc(32, 7), expiry: 123,
    }))
    const revokeCallLeases = vi.fn()
    const bridge = new QQKernelBridge({ mediaGateway: { issueLease, revokeCallLeases } })
    const subscription = bridge.subscribe()
    const events = subscription[Symbol.asyncIterator]()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0, token: 'bridge-token' })
    await server.start()
    const endpoint = `http://127.0.0.1:${server.address().port}/v1/calls/media-lease`
    const request = (callId: unknown, token = 'bridge-token') => fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId }),
    })

    expect((await request('inactive-call', 'wrong-token')).status).toBe(401)
    expect((await request('inactive-call')).status).toBe(403)
    f.emitAVSDK('OnInviteActionToAVSDK', {
      relation_id: '1715311957', invite_type: 1, from_uid: 'uid-1715311957',
    }, 0, 'media-lease-carrier')
    const incoming = await nextCallSignal(events)

    expect((await request('wrong-call')).status).toBe(403)
    const issued = await request(incoming.callId)
    expect(issued.status).toBe(200)
    await expect(issued.json()).resolves.toEqual({
      version: 1, socketPath: '/run/qq-pulse/qqnt-media.sock', leaseId: 'a'.repeat(32),
      token: Buffer.alloc(32, 7).toString('base64url'), expiry: 123,
    })
    expect(issueLease).toHaveBeenCalledWith({ callId: incoming.callId })

    f.emitAVSDK('onS2CActionToAVSDK', { destroyReason: 1 }, 14)
    await expect(nextCallSignal(events)).resolves.toMatchObject({ signal: 'ended', callId: incoming.callId })
    expect((await request(incoming.callId)).status).toBe(403)
    expect(revokeCallLeases).toHaveBeenCalledWith(incoming.callId)
    f.emitAVSDK('onS2CActionToAVSDK', { destroyReason: 1 }, 14)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(revokeCallLeases).toHaveBeenCalledTimes(1)
    bridge.unsubscribe(subscription)
    bridge.detach()
    await server.stop()

    const disabled = new QQKernelBridge()
    disabled.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(disabled, { port: 0, token: 'bridge-token' })
    await server.start()
    const unavailable = await fetch(`http://127.0.0.1:${server.address().port}/v1/calls/media-lease`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer bridge-token' },
      body: JSON.stringify({ callId: 'inactive-call' }),
    })
    expect(unavailable.status).toBe(503)
    await expect(unavailable.json()).resolves.toEqual({ error: 'media lease unavailable' })
    disabled.detach()
  })

  it('controls only the exact active call through the authenticated HTTP route', async () => {
    const f = fixture()
    const control = vi.fn().mockResolvedValue(undefined)
    const bridge = new QQKernelBridge({ callController: { control } })
    const subscription = bridge.subscribe()
    const events = subscription[Symbol.asyncIterator]()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0, token: 'bridge-token' })
    await server.start()
    const endpoint = `http://127.0.0.1:${server.address().port}/v1/calls/control`
    const request = (callId: unknown, operation: unknown, token = 'bridge-token') => fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, operation }),
    })

    expect((await request('inactive', 'accept', 'wrong')).status).toBe(401)
    expect((await request('inactive', 'answer')).status).toBe(400)
    expect((await request('inactive', 'accept')).status).toBe(403)
    f.emitAVSDK('OnInviteActionToAVSDK', {
      relation_id: '1715311957', invite_type: 1, from_uid: 'uid-1715311957',
    }, 0, 'http-renderer-control')
    const incoming = await nextCallSignal(events)

    expect((await request('stale-call', 'accept')).status).toBe(403)
    const accepted = await request(incoming.callId, 'accept')
    expect(accepted.status).toBe(200)
    await expect(accepted.json()).resolves.toEqual({ ok: true })
    expect(control).toHaveBeenCalledOnce()
    expect(control).toHaveBeenCalledWith('accept')

    expect((await request(incoming.callId, 'hangup')).status).toBe(200)
    expect(control).toHaveBeenLastCalledWith('hangup')
    bridge.unsubscribe(subscription)
    bridge.detach()
  })

  it('redacts media lease query values from every request log target', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-bridge-server-'))
    tempPaths.push(directory)
    const slowRequestPath = join(directory, 'slow.log')
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    server = new QQBridgeServer(bridge, { port: 0, slowRequestThresholdMs: -1, slowRequestPath })
    await server.start()
    const callId = 'query-call-id-must-not-log'

    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/calls/media-lease?callId=${callId}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
    })

    expect(response.status).toBe(500)
    const messages = [
      ...consoleLog.mock.calls, ...consoleWarn.mock.calls, ...consoleError.mock.calls,
    ].map(([message]) => String(message)).filter((message) => message.includes('HTTP request') || message.includes('slow HTTP request'))
    expect(messages).toEqual(expect.arrayContaining([
      expect.stringContaining('HTTP request start'),
      expect.stringContaining('HTTP request complete'),
      expect.stringContaining('HTTP request failed'),
      expect.stringContaining('slow HTTP request'),
    ]))
    for (const message of messages) expect(message).toContain('target="/v1/calls/media-lease"')
    expect(messages.join('\n')).not.toContain(callId)
    const [slowRecord] = (await readFile(slowRequestPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    expect(slowRecord).toMatchObject({ target: '/v1/calls/media-lease', route: '/v1/calls/media-lease' })
    expect(JSON.stringify(slowRecord)).not.toContain(callId)
  })

  it('rejects oversized voice bodies before staging, including chunked requests', async () => {
    const f = fixture()
    const root = await mkdtemp(join(tmpdir(), 'qqnt-voice-http-limit-'))
    tempPaths.push(root)
    const bridge = new QQKernelBridge({ tempPath: join(root, 'cache-root'), voiceInputLimitBytes: 4 })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: root })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const endpoint = `http://127.0.0.1:${server.address().port}/v1/messages`
    const manifest = Buffer.from(JSON.stringify({
      conversationId: 'uid-1715311957', media: [{ kind: 'voice', name: 'voice.ogg' }],
    })).toString('base64url')

    const declared = await fetch(endpoint, {
      method: 'POST', headers: { 'x-qqnt-manifest': manifest, 'content-length': '5' }, body: Uint8Array.of(1, 2, 3, 4, 5),
    })
    expect(declared.status).toBe(413)

    const chunked = await fetch(endpoint, {
      method: 'POST', headers: { 'x-qqnt-manifest': manifest },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2, 3))
          controller.enqueue(Uint8Array.of(4, 5, 6))
          controller.close()
        },
      }),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' })
    expect(chunked.status).toBe(500)
    await expect(chunked.json()).resolves.toMatchObject({ error: expect.stringContaining('voice input exceeds') })
    await expect(readdir(join(root, '.qqnt-bridge-staging', 'voice')).catch(() => [])).resolves.toEqual([])
    expect(f.msg.sendMsg).not.toHaveBeenCalled()
  })

  it('serves a data-line dialog, history, and native send through the HTTP API', async () => {
    const f = fixture()
    const deviceRecord: MsgRecord = {
      ...f.message,
      msgId: 'device-http-message',
      chatType: 134,
      peerUid: 'mobile-device',
      peerUin: '',
      peerName: '我的电脑',
      elements: [{ elementType: 1, elementId: 'text', textElement: { content: 'from device' } }],
    }
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0,
      errMsg: '',
      relation: [{
        chatType: 134, peerUid: 'mobile-device', peerUin: '', peerName: '我的电脑',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: deviceRecord.msgId,
        msgTime: deviceRecord.msgTime, senderUid: 'self', senderUin: '10000', abstractContent: [],
      }],
    })
    f.msg.getMsgsByMsgId.mockResolvedValue({ result: 0, errMsg: '', msgList: [deviceRecord] })
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [deviceRecord] })
    f.msg.sendMsg.mockImplementationOnce(async (_id, peer, elements) => {
      expect(peer).toMatchObject({ chatType: 134, peerUid: 'mobile-device' })
      queueMicrotask(() => f.emitSent({
        ...deviceRecord, msgId: 'device-http-sent', sendStatus: 2, elements,
      }))
      return { result: 0, errMsg: '' }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`

    const dialogsResponse = await fetch(`${base}/dialogs`)
    expect(dialogsResponse.status).toBe(200)
    await expect(dialogsResponse.json()).resolves.toMatchObject({
      conversations: [{ id: 'device:134:mobile-device', title: '我的电脑', chatType: 134 }],
    })
    const historyResponse = await fetch(
      `${base}/conversations/${encodeURIComponent('device:134:mobile-device')}/history?limit=20`,
    )
    expect(historyResponse.status).toBe(200)
    await expect(historyResponse.json()).resolves.toMatchObject({
      messages: [{ id: 'device-http-message', conversationId: 'device:134:mobile-device' }],
    })
    const manifest = Buffer.from(JSON.stringify({
      conversationId: 'device:134:mobile-device', text: 'saved over HTTP',
    })).toString('base64url')
    const sendResponse = await fetch(`${base}/messages`, {
      method: 'POST', headers: { 'x-qqnt-manifest': manifest }, body: new Uint8Array(),
    })
    expect(sendResponse.status).toBe(200)
    await expect(sendResponse.json()).resolves.toMatchObject({
      id: 'device-http-sent', conversationId: 'device:134:mobile-device',
      parts: [{ type: 'text', text: 'saved over HTTP' }],
    })
    expect(f.protocolSend).not.toHaveBeenCalled()
  })

  it('E2E: sends a group file whose QQ echo was renamed to `名字.1` over the HTTP API', async () => {
    const f = fixture()
    const name = '再见云运动-3.6.7-xposed模块.apk'
    const size = 4497953
    const md5 = 'a6b8537b97d58b417d3dfdd1030b15d2'
    const sha1 = '13a936c521299ecb9702d0b63e6458171f926bba'
    vi.spyOn(QQPacketClient.prototype, 'prepareFileUpload').mockResolvedValue({
      upload: { fileUuid: '/uuid-file-1', exists: true, commandId: 71 },
    })
    vi.spyOn(QQPacketClient.prototype, 'completeFileUpload').mockResolvedValue()
    vi.spyOn(QQPacketClient.prototype, 'publishGroupFile').mockImplementation(async (peerUin, fileUuid) => {
      // 群里已有同名文件：QQ 落库时把它改名成 `名字.1`，并照常产生一条自己的消息。
      queueMicrotask(() => f.emitReceived([{
        ...f.message,
        msgId: 'm-renamed-group-file', msgSeq: '13056', chatType: 2,
        peerUid: peerUin, peerUin, sendStatus: 2, elements: [{
          elementType: 3, elementId: 'file-element', fileElement: {
            fileName: `${name}.1`, fileSize: String(size), filePath: '', fileUuid, fileSubId: '',
            fileMd5: '', fileSha: '', fileSha3: '', file10MMd5: '',
          },
        }],
      }]))
      return { published: true }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`

    const prepared = await fetch(`${base}/uploads/prepare`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conversationId: '1058754719',
        media: { kind: 'file', name, size, md5, sha1, file10MMd5: md5 },
      }),
    })
    expect(prepared.status, await prepared.clone().text()).toBe(200)
    const plan = await prepared.json() as { prepared: { kind: string, fileUuid: string } }
    expect(plan).toMatchObject({ prepared: { kind: 'file', fileUuid: '/uuid-file-1' } })
    expect(plan).not.toHaveProperty('highway')

    const sendResponse = await fetch(`${base}/messages`, {
      method: 'POST',
      headers: {
        'x-qqnt-manifest': Buffer.from(JSON.stringify({
          conversationId: '1058754719',
          parts: [{ type: 'media', media: { kind: 'file', name, size, md5, sha1, file10MMd5: md5 }, prepared: plan.prepared }],
        })).toString('base64url'),
      },
      body: new Uint8Array(),
    })
    expect(sendResponse.status, await sendResponse.clone().text()).toBe(200)
    // 发送方拿回的是自己选的文件名，而不是 QQ 落库时改出来的 `名字.1`。
    await expect(sendResponse.json()).resolves.toMatchObject({
      id: 'm-renamed-group-file',
      parts: [{ type: 'media', media: { kind: 'file', name, locator: { fileName: name } } }],
    })
  })

  it('E2E: keeps the group-files HTTP request open until the native callback after a numeric dispatch token', async () => {
    const f = fixture()
    f.richMedia.getGroupFileList.mockImplementation((_groupCode, params) => {
      setTimeout(() => f.emitGroupFiles({
        retCode: 0, retMsg: '', clientWording: '', isEnd: true,
        item: [], allFileCount: 0, nextIndex: params.startIndex, reqId: 912,
      }), 10)
      return 912
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`

    const response = await fetch(
      `${base}/conversations/${encodeURIComponent('2:1058754719')}/group-files?limit=20`,
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ items: [], total: 0 })
    expect(f.richMedia.getGroupFileList).toHaveReturnedWith(912)
  })

  it('E2E: serializes native binary group-file hashes as JSON-safe hex', async () => {
    const f = fixture()
    f.richMedia.getGroupFileList.mockImplementation(() => {
      queueMicrotask(() => f.emitGroupFiles({
        retCode: 0, retMsg: '', clientWording: '', isEnd: true,
        allFileCount: 1, nextIndex: 1, reqId: 913,
        item: [{
          peerId: '1058754719', type: 1,
          fileInfo: {
            fileModelId: 'model-b', fileId: 'uuid-b', fileName: 'binary.bin', fileSize: '3',
            busId: 102, uploadedSize: '3', uploadTime: 200, deadTime: 0, downloadTimes: 0,
            // QQNT may expose digest bytes as a string rather than hex.
            md5: '\u0000\u0014\ud800', sha: 'A0b1', sha3: '', uploaderLocalPath: '',
            uploaderName: 'Bob', uploaderUin: '43', parentFolderId: '', localPath: '',
            transStatus: 0, transType: 0, elementId: 'element-b', isFolder: false,
          },
        }],
      }))
      return 913
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`

    const response = await fetch(
      `${base}/conversations/${encodeURIComponent('2:1058754719')}/group-files?limit=20`,
    )
    expect(response.status).toBe(200)
    const page = await response.json()
    expect(page.items[0].media.locator).toMatchObject({
      md5: '0014efbfbd', sha: 'a0b1',
    })
    expect(JSON.stringify(page)).not.toContain('\\u0000')
  })

  it('serves status, dialogs, and a chunked send endpoint', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}/v1`
    await expect(fetch(`${base}/status`).then((response) => response.json())).resolves.toMatchObject({
      protocolVersion: 37, ready: true, selfUin: '10000',
    })
    const dialogs = await fetch(`${base}/dialogs`)
    expect(dialogs.status).toBe(200)
    expect(dialogs.headers.get('cache-control')).toBe('private, no-cache')
    expect(dialogs.headers.get('vary')).toBe('authorization')
    const dialogsEtag = dialogs.headers.get('etag')
    expect(dialogsEtag).toMatch(/^"[A-Za-z0-9_-]+"$/)
    await expect(dialogs.json()).resolves.toMatchObject({
      conversations: [{ peerUin: '1715311957' }],
    })
    const unchangedDialogs = await fetch(`${base}/dialogs`, {
      headers: { 'if-none-match': dialogsEtag! },
    })
    expect(unchangedDialogs.status).toBe(304)
    expect(unchangedDialogs.headers.get('etag')).toBe(dialogsEtag)
    expect(await unchangedDialogs.text()).toBe('')
    const history = await fetch(`${base}/conversations/uid-1715311957/history?limit=20`)
    expect(history.status).toBe(200)
    const historyEtag = history.headers.get('etag')
    expect(historyEtag).toMatch(/^"[A-Za-z0-9_-]+"$/)
    await history.json()
    const unchangedHistory = await fetch(`${base}/conversations/uid-1715311957/history?limit=20`, {
      headers: { 'if-none-match': historyEtag! },
    })
    expect(unchangedHistory.status).toBe(304)
    expect(unchangedHistory.headers.get('etag')).toBe(historyEtag)
    expect(await unchangedHistory.text()).toBe('')
    expect((await fetch(`${base}/conversations/uid-1715311957/search?q=hello&limit=10`)).status).toBe(404)
    f.msg.getMsgsBySeqAndCount.mockResolvedValueOnce({
      result: 0, errMsg: '', msgList: [{ ...f.message, msgId: 'http-seq', msgSeq: '41' }],
    })
    const bySequence = await fetch(`${base}/conversations/uid-1715311957/history?beforeSeq=42&limit=5`)
    expect(bySequence.status).toBe(200)
    await expect(bySequence.json()).resolves.toMatchObject({
      messages: [{ id: 'http-seq' }], sequenceRange: { min: '41', max: '41' },
    })
    expect(f.msg.getMsgsBySeqAndCount).toHaveBeenLastCalledWith(expect.anything(), '42', 5, true, true)
    await expect(fetch(`${base}/conversations/${encodeURIComponent('2:1058754719')}/group-files?limit=20`)
      .then((response) => response.json())).resolves.toEqual({ items: [], total: 0 })
    expect(f.richMedia.getGroupFileList).toHaveBeenCalledWith('1058754719', expect.objectContaining({
      startIndex: 0, fileCount: 20,
    }))
    const prepare = vi.spyOn(bridge, 'prepareMediaUpload').mockResolvedValueOnce({
      prepared: { kind: 'image', fileUuid: 'http-prepared', msgInfo: 'bXNn' },
    })
    const uploadPlan = await fetch(`${base}/uploads/prepare`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: 'uid-1715311957', media: {
        kind: 'image', name: 'http.png', size: 3,
        md5: '5289df737df57326fcdd22597afb1fac', sha1: '7037807198c22a7d2b0807371d763779a84fdfcf',
      } }),
    })
    expect(uploadPlan.status).toBe(200)
    await expect(uploadPlan.json()).resolves.toEqual({
      prepared: { kind: 'image', fileUuid: 'http-prepared', msgInfo: 'bXNn' },
    })
    expect(prepare).toHaveBeenCalledWith('uid-1715311957', expect.objectContaining({
      kind: 'image', name: 'http.png', size: 3,
    }))
    prepare.mockRejectedValueOnce(new QQMediaUploadRejectedError(
      'QQ group file upload preparation failed: 永久空间不足, 请清理文件列表后重试 (-403)',
    ))
    const rejectedUpload = await fetch(`${base}/uploads/prepare`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: '1058754719', media: {
        kind: 'file', name: 'full.bin', size: 3,
        md5: '5289df737df57326fcdd22597afb1fac', sha1: '7037807198c22a7d2b0807371d763779a84fdfcf',
      } }),
    })
    expect(rejectedUpload.status).toBe(422)
    await expect(rejectedUpload.json()).resolves.toEqual({
      error: 'QQ group file upload preparation failed: 永久空间不足, 请清理文件列表后重试 (-403)',
    })
    const manifest = Buffer.from(JSON.stringify({
      conversationId: 'uid-1715311957', text: 'via HTTP',
    })).toString('base64url')
    const response = await fetch(`${base}/messages`, {
      method: 'POST', headers: { 'x-qqnt-manifest': manifest }, body: new Uint8Array(),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ id: 'm1' })
    const read = await fetch(`${base}/messages/read`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: 'uid-1715311957', messageId: 'm1' }),
    })
    expect(read.status).toBe(200)
    await expect(read.json()).resolves.toMatchObject({ ok: true, unreadCount: 0, readMessageId: 'm1' })
    expect(f.msg.setSpecificMsgReadAndReport).toHaveBeenCalledWith(
      expect.objectContaining({ chatType: 1, peerUid: 'uid-1715311957' }), 'm1',
    )
    f.msg.setSpecificMsgReadAndReport.mockResolvedValueOnce({
      result: 4, errMsg: 'Data Not Existed!',
    })
    const repeatedRead = await fetch(`${base}/messages/read`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: 'uid-1715311957', messageId: 'already-gone' }),
    })
    expect(repeatedRead.status).toBe(200)
    await expect(repeatedRead.json()).resolves.toMatchObject({ ok: true, unreadCount: 0, readMessageId: 'already-gone' })
  })

  it('E2E: sends an ordered HTTP body as interleaved text and image elements', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`
    const png = completePng(1, 1)
    const manifest = Buffer.from(JSON.stringify({
      conversationId: 'uid-1715311957',
      mediaFraming: 'length-prefixed-v1',
      parts: [
        { type: 'text', text: 'leading' },
        {
          type: 'media',
          media: { kind: 'image', name: 'first.png', size: png.length, mimeType: 'image/png' },
        },
        { type: 'text', text: 'closing' },
        {
          type: 'media',
          media: { kind: 'image', name: 'second.png', size: png.length, mimeType: 'image/png' },
        },
      ],
    })).toString('base64url')

    const response = await fetch(`${base}/messages`, {
      method: 'POST',
      headers: { 'x-qqnt-manifest': manifest, 'content-length': String(png.length * 2 + 16) },
      body: framedUpload(png, png),
    })

    expect(response.status, await response.clone().text()).toBe(200)
    const parts = f.protocolSend.mock.calls.at(-1)?.[3] ?? []
    expect(parts.map((part) => part.kind)).toEqual(['text', 'image', 'text', 'image'])
    expect(parts[0]).toMatchObject({ kind: 'text', text: 'leading' })
    expect(parts[2]).toMatchObject({ kind: 'text', text: 'closing' })
  })

  it('returns and negatively caches missing favorite sticker assets as HTTP 404', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge({ stickerMissingCacheTtlMs: 10_000 })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    vi.spyOn(bridge, 'getDirectUrl').mockResolvedValue({
      url: 'https://cdn.invalid/missing-favorite.png', expiresAt: Date.now() + 60_000,
    })
    const originalFetch = globalThis.fetch
    const fetchAsset = vi.fn(async () => new Response(null, { status: 404 }))
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith('https://cdn.invalid/')
        ? fetchAsset()
        : originalFetch(input, init))
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`
    const body = JSON.stringify({
      kind: 'favorite', resId: 'missing-favorite', path: '', name: 'missing.png', animated: false,
      locator: {
        messageId: 'sticker-message', elementId: 'sticker-element', chatType: 2,
        peerUid: 'group', kind: 'image', fileName: 'missing.png', fileUuid: 'missing-uuid',
      },
    })

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(`${base}/stickers/asset`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      })
      expect(response.status).toBe(404)
      await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining('favorite sticker') })
    }
    expect(fetchAsset).toHaveBeenCalledOnce()
  })

  it('streams a QQ favorite from its native CDN URL when the local collection file is absent', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const originalFetch = globalThis.fetch
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const fetchAsset = vi.fn(async () => new Response(bytes, {
      status: 200, headers: { 'content-type': 'image/png', 'content-length': String(bytes.length) },
    }))
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      String(input) === 'https://cdn.example/favorite.png'
        ? fetchAsset()
        : originalFetch(input, init))
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`

    const response = await fetch(`${base}/stickers/asset`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        kind: 'favorite', resId: 'cdn-favorite', path: '/missing/favorite.png',
        name: 'favorite.png', animated: false, url: 'https://cdn.example/favorite.png',
      }),
    })

    expect(response.status).toBe(200)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    expect(fetchAsset).toHaveBeenCalledOnce()
  })

  it('preserves a remote QQ favorite aspect ratio across the HTTP collection pipeline', async () => {
    const f = fixture()
    f.msg.fetchFavEmojiList.mockResolvedValue({
      result: 0, errMsg: '', emojiInfoList: [{
        emoPath: '/missing/wide.png', isExist: false, resId: 'wide-favorite',
        url: 'https://cdn.example/wide-favorite.png', md5: 'wide-md5',
        emoOriginalPath: '', thumbPath: '', isAPNG: false, isMarkFace: false,
        eId: '', epId: '', desc: 'Wide favorite',
      }],
    })
    const originalFetch = globalThis.fetch
    const png = completePng(640, 360)
    const fetchAsset = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(png, {
      status: 206,
      headers: {
        'content-type': 'image/png',
        'content-range': `bytes 0-${png.length - 1}/54321`,
      },
    }))
    vi.spyOn(globalThis, 'fetch').mockImplementation((input: string | URL | Request, init?: RequestInit) =>
      String(input) === 'https://cdn.example/wide-favorite.png'
        ? fetchAsset(input, init)
        : originalFetch(input, init))
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()

    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/stickers/saved`)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      stickers: [{
        stickerId: 'favorite:wide-md5', width: 640, height: 360, size: 54_321, version: 2,
        reference: { width: 640, height: 360, size: 54_321, mimeType: 'image/png' },
      }],
    })
    expect(fetchAsset).toHaveBeenCalledWith(
      'https://cdn.example/wide-favorite.png',
      expect.objectContaining({ headers: { range: 'bytes=0-262143' } }),
    )
  })

  it('decrypts an animated market sticker across the HTTP favorite pipeline', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-http-favorite-market-'))
    tempPaths.push(directory)
    const dynamicPath = join(directory, 'market.gif.encrypt')
    const gif = Buffer.from('GIF89a-http-favorite')
    await writeFile(dynamicPath, gif.map((byte, index) => index % 50 < 20 ? ~byte : byte))
    let favoritePath: string | undefined
    f.msg.addFavEmoji.mockImplementation(async (request) => {
      favoritePath = request.emojiPath
      expect(await readFile(request.emojiPath)).toEqual(gif)
      return { result: 0, errMsg: '', isExist: 0 }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()

    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/stickers/saved`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        saved: true,
        reference: {
          kind: 'market', packageId: '42', stickerId: 'emoji-a', name: '[Wave]', key: 'secret',
          width: 320, height: 180, animated: true, dynamicPath,
        },
      }),
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(f.msg.addFavEmoji).toHaveBeenCalledWith(expect.objectContaining({
      emojiId: 'emoji-a', packageId: 42, isMarkFace: true,
    }))
    expect(favoritePath).toBeDefined()
    expect(existsSync(favoritePath!)).toBe(false)
  })

  it('keeps image and sticker origin IDs across the HTTP-to-WebSocket send pipeline', async () => {
    const f = fixture()
    f.msg.getMsgUniqueId.mockReturnValue('0')
    let sendIndex = 0
    f.protocolSend.mockImplementation(async (_chatType, _peerUid, _peerUin, parts) => {
      const elements = parts.flatMap(testProtocolElements)
      const messageId = `media-http-${++sendIndex}`
      queueMicrotask(async () => {
        await f.emitSent({
          ...f.message, msgId: messageId, msgTime: '0', sendStatus: 1,
          elements: [{ elementType: 1, elementId: 'placeholder', textElement: { content: '[媒体]' } }],
        })
        await f.emitMessages([{ ...f.message, msgId: messageId, sendStatus: 2, elements }])
      })
      return { sequence: BigInt(sendIndex), clientSequence: BigInt(sendIndex), sendTime: 0 }
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/events/ws')
    await once(socket, 'open')
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const cases = [
      {
        kind: 'image', originRequestId: 'http-image-origin', body: png,
        manifest: {
          conversationId: 'uid-1715311957', originRequestId: 'http-image-origin',
          media: [{ kind: 'image', name: 'http-echo.png', size: png.length }],
        },
      },
      {
        kind: 'sticker', originRequestId: 'http-sticker-origin', body: new Uint8Array(),
        manifest: {
          conversationId: 'uid-1715311957', originRequestId: 'http-sticker-origin',
          sticker: {
            kind: 'sysface', faceId: '476', faceType: 3, name: '/不是吧', animated: true,
            packId: '3', stickerId: '476', sourceType: 1, stickerType: 2,
          },
        },
      },
    ]

    for (const item of cases) {
      const nextFrame = once(socket, 'message')
      const response = await fetch(`${base}/messages`, {
        method: 'POST',
        headers: { 'x-qqnt-manifest': Buffer.from(JSON.stringify(item.manifest)).toString('base64url') },
        body: item.body,
      })
      const responseMessage = await response.json() as { id: string, originRequestId?: string }
      const [raw] = await nextFrame
      const frame = JSON.parse(raw.toString())

      expect(response.status).toBe(200)
      expect(responseMessage).toMatchObject({ originRequestId: item.originRequestId })
      expect(frame).toMatchObject({ event: {
        type: 'message',
        message: { id: responseMessage.id, originRequestId: item.originRequestId, outgoing: true },
      } })
    }
    socket.close()
    await once(socket, 'close')
  })

  it('does not hijack a concurrent incoming group sticker across the HTTP-to-WebSocket pipeline', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-http-sticker-race-'))
    tempPaths.push(directory)
    const sourcePath = join(directory, 'self-sticker.png')
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    await writeFile(sourcePath, png)
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'top-msg', msgTime: '1796061880',
        senderUid: 'u_other', senderUin: '1944959603', abstractContent: [],
      }],
    })
    f.imageUpload.mockResolvedValueOnce({
      fileUuid: 'http-self-sticker-uuid', ipv4s: [], msgInfo: Buffer.from('msg-info'), msgInfoBodies: [],
    })
    let releaseSend!: (value: { sequence: bigint, clientSequence: bigint, sendTime: number }) => void
    const sendStarted = new Promise<void>((resolve) => {
      f.protocolSend.mockImplementationOnce(() => {
        resolve()
        return new Promise((done) => { releaseSend = done })
      })
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
    await bridge.getDialogs()
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/events/ws')
    await once(socket, 'open')

    const frames: Array<{ event: { type: string, message?: { id: string, outgoing: boolean, senderId: string, originRequestId?: string } } }> = []
    const receiveFrame = () => new Promise<typeof frames[number]>((resolve) => {
      socket.once('message', (raw) => {
        const parsed = JSON.parse(raw.toString()) as typeof frames[number]
        frames.push(parsed)
        resolve(parsed)
      })
    })

    const manifest = {
      conversationId: '1002974327',
      originRequestId: 'http-group-sticker-origin',
      sticker: {
        kind: 'favorite', resId: 'self-res', path: sourcePath, name: 'self-sticker.png',
        width: 1, height: 1, animated: false,
      },
    }
    const responsePromise = fetch(`${base}/messages`, {
      method: 'POST',
      headers: { 'x-qqnt-manifest': Buffer.from(JSON.stringify(manifest)).toString('base64url') },
      body: new Uint8Array(),
    })
    await sendStarted

    const nowSeconds = String(Math.floor(Date.now() / 1000))
    const firstFramePromise = receiveFrame()
    await f.emitMessages([{
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: '7714027062691651212', msgSeq: '2553422', msgTime: nowSeconds,
      sendType: 0, senderUid: 'u_other', senderUin: '1944959603', sendStatus: 2,
      elements: [{
        elementType: 2, elementId: 'other-pic', picElement: {
          fileName: 'other.jpg', fileSize: '59257', picWidth: 1080, picHeight: 1243,
          md5HexStr: '4b7119a9928152ebff4c72c7386e004d',
          fileUuid: 'other-sticker-uuid', fileSubId: '', picSubType: 1,
        },
      }],
    }])
    const firstFrame = await firstFramePromise
    expect(firstFrame.event).toMatchObject({
      type: 'message',
      message: { id: '7714027062691651212', outgoing: false, senderId: 'u_other' },
    })
    expect(firstFrame.event.message?.originRequestId).toBeUndefined()

    const secondFramePromise = receiveFrame()
    releaseSend({ sequence: 2553423n, clientSequence: 0n, sendTime: Number(nowSeconds) })
    await f.emitMessages([{
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: '7714027062691651612', msgSeq: '2553423', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{
        elementType: 2, elementId: 'self-pic', picElement: {
          fileName: 'self-sticker.png', fileSize: String(png.length), picWidth: 1, picHeight: 1,
          md5HexStr: 'e44e7ecfec99356632c13cd3eaa3e250',
          fileUuid: 'http-self-sticker-uuid', fileSubId: '', picSubType: 1,
        },
      }],
    }])

    const response = await responsePromise
    const responseMessage = await response.json() as { id: string, outgoing: boolean, senderId: string, originRequestId?: string }
    const secondFrame = await secondFramePromise
    socket.close()
    await once(socket, 'close')

    expect(response.status).toBe(200)
    expect(responseMessage).toMatchObject({
      id: '7714027062691651612',
      outgoing: true,
      senderId: 'self',
      originRequestId: 'http-group-sticker-origin',
    })
    expect(secondFrame.event).toMatchObject({
      type: 'message',
      message: {
        id: '7714027062691651612',
        outgoing: true,
        senderId: 'self',
        originRequestId: 'http-group-sticker-origin',
      },
    })
  })

  it('serves a hydrated image as the dialog top message instead of QQ recent abstract text', async () => {
    const f = fixture()
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: 'image-group', peerUin: 'image-group', peerName: 'Image Group',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'image-top',
        msgTime: '1800000088', senderUid: 'member', senderUin: '42',
        abstractContent: [{ elementType: 2, content: '[图片]' }],
      }],
    })
    f.msg.getMsgsByMsgId.mockResolvedValue({
      result: 0, errMsg: '', msgList: [{
        ...f.message,
        msgId: 'image-top', msgSeq: '88', msgTime: '1800000088', chatType: 2,
        peerUid: 'image-group', peerUin: 'image-group', peerName: 'Image Group',
        senderUid: 'member', senderUin: '42', sendType: 2,
        elements: [{ elementType: 2, elementId: 'image-element', picElement: {
          fileName: 'top.jpg', fileSize: '1024', picWidth: 640, picHeight: 480,
          md5HexStr: 'top-md5', fileUuid: 'top-uuid', fileSubId: '', picSubType: 0,
        } }],
      }],
    })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const url = `http://127.0.0.1:${server.address().port}/v1/dialogs`

    const first = await fetch(url).then((response) => response.json()) as {
      conversations: Array<{ lastMessage?: { parts: unknown[] } }>
    }
    expect(first.conversations[0]?.lastMessage).toMatchObject({
      id: 'image-top', msgSeq: '88',
      parts: [{ type: 'media', media: { kind: 'image', name: 'top.jpg', width: 640, height: 480 } }],
    })
    expect(JSON.stringify(first)).not.toContain('[图片]')

    await fetch(url)
    expect(f.msg.getMsgsByMsgId).toHaveBeenCalledOnce()
  })

  it('passes opaque reaction actor offsets through the HTTP API', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const message = {
      ...f.message,
      chatType: 2 as const,
      peerUid: '1058754719',
      peerUin: '1058754719',
      emojiLikesList: [{ emojiType: '2', emojiId: '128522', likesCnt: '2', isClicked: false }],
    }
    f.msg.getMsgsByMsgId.mockResolvedValue({ result: 0, errMsg: '', msgList: [message] })
    f.msg.getMsgEmojiLikesList
      .mockResolvedValueOnce({
        result: 0, errMsg: '', cookie: 'next', isFirstPage: true, isLastPage: false,
        emojiLikesList: [{ tinyId: 'actor-a', nickName: 'Alice', headUrl: '' }],
      })
      .mockResolvedValueOnce({
        result: 0, errMsg: '', cookie: 'done', isFirstPage: false, isLastPage: true,
        emojiLikesList: [{ tinyId: 'actor-b', nickName: 'Bob', headUrl: '' }],
      })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1/messages/reactions/list`
    const first = await fetch(`${base}?conversationId=1058754719&messageId=m1&reactionKey=2%3A128522&limit=1`)
      .then((response) => response.json()) as { actors: unknown[], nextOffset?: string }
    expect(first).toMatchObject({
      actors: [{ reactionKey: '2:128522', actor: { userId: 'actor-a' } }],
      nextOffset: expect.any(String),
    })
    const second = await fetch(`${base}?conversationId=1058754719&messageId=m1&reactionKey=2%3A128522&limit=1&offset=${encodeURIComponent(first.nextOffset!)}`)
      .then((response) => response.json())
    expect(second).toMatchObject({
      actors: [{ reactionKey: '2:128522', actor: { userId: 'actor-b' } }],
    })
  })

  it('passes the persisted message sequence through reaction HTTP lookups', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const message = {
      ...f.message,
      msgId: 'current-id',
      msgSeq: '411715',
      chatType: 2 as const,
      peerUid: '1058754719',
      peerUin: '1058754719',
      emojiLikesList: [{ emojiType: '2', emojiId: '128522', likesCnt: '1', isClicked: false }],
    }
    f.msg.getMsgsByMsgId.mockResolvedValue({ result: 0, errMsg: '', msgList: [] })
    f.msg.getMsgsBySeqAndCount.mockResolvedValue({ result: 0, errMsg: '', msgList: [message] })
    f.msg.getMsgEmojiLikesList.mockResolvedValue({
      result: 0, errMsg: '', cookie: '', isFirstPage: true, isLastPage: true,
      emojiLikesList: [{ tinyId: 'actor-a', nickName: 'Alice', headUrl: '' }],
    })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1/messages/reactions`
    const response = await fetch(
      `${base}?conversationId=1058754719&messageId=stale-id&messageSequence=411715`,
    ).then((value) => value.json())

    expect(response).toMatchObject({
      reactions: [{ key: '2:128522', recentActors: [{ userId: 'actor-a' }] }],
    })
    expect(f.msg.getMsgsBySeqAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ peerUid: '1058754719' }), '411715', 1, true, true,
    )
  })

  it('streams an S2C-pushed reaction over WebSocket', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    vi.spyOn(bridge as unknown as { initializePlatformData(): Promise<void> }, 'initializePlatformData').mockResolvedValue()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const conversation = bridge.getConversation('1058754719')
    const target = {
      ...f.message,
      msgId: 'ws-pushed-reaction-target', msgSeq: '799177', chatType: 2 as const,
      peerUid: '1058754719', peerUin: '1058754719', sendType: 0,
      senderUid: 'member-a', senderUin: '42', emojiLikesList: [],
    }
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [target] })
    await bridge.getHistory(conversation)
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/v1/events/ws`)
    await once(socket, 'open')
    const frame = once(socket, 'message')

    f.emitS2C(groupReactionPushBytes({ operatorUid: 'actor-a', currentCount: 1 }))

    const [raw] = await frame
    expect(JSON.parse(raw.toString())).toMatchObject({ event: {
      type: 'message-reactions',
      eventId: expect.stringMatching(/^reaction-push:ws-pushed-reaction-target:/),
      target: { messageId: 'ws-pushed-reaction-target' },
      context: { reactions: [{ key: '2:10068', count: 1 }] },
    } })
    socket.close()
    await once(socket, 'close')
  })

  it('streams events over WebSocket, resumes by event id, and removes closed subscribers', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`
    await expect(fetch(`${base}/events`)).resolves.toMatchObject({ status: 404 })

    const firstSocket = new WebSocket(base.replace('http:', 'ws:') + '/events/ws')
    await once(firstSocket, 'open')
    expect(bridge.events.size).toBe(1)
    const firstFrame = once(firstSocket, 'message')
    f.emitReceived([{
      ...f.message, msgId: 'ws-first', msgSeq: '100', sendType: 0,
      senderUid: 'friend', senderUin: '42', sendNickName: 'Friend',
    }])
    const [firstRaw] = await firstFrame
    const first = JSON.parse(firstRaw.toString())
    expect(first).toMatchObject({ id: '1', event: { type: 'message', message: { id: 'ws-first' } } })
    firstSocket.close()
    await once(firstSocket, 'close')
    await vi.waitFor(() => expect(bridge.events.size).toBe(0))

    const observation = bridge.subscribe()
    const observed = observation[Symbol.asyncIterator]().next()
    f.emitReceived([{
      ...f.message, msgId: 'ws-second', msgSeq: '101', sendType: 0,
      senderUid: 'friend', senderUin: '42', sendNickName: 'Friend',
    }])
    await observed
    bridge.unsubscribe(observation)
    const resumedSocket = new WebSocket(base.replace('http:', 'ws:') + '/events/ws?lastEventId=1')
    const [secondRaw] = await once(resumedSocket, 'message')
    const second = JSON.parse(secondRaw.toString())
    expect(second).toMatchObject({ id: '2', event: { type: 'message', message: { id: 'ws-second' } } })
    resumedSocket.close()
    await once(resumedSocket, 'close')
    await vi.waitFor(() => expect(bridge.events.size).toBe(0))
  })

  it('bounds stale-cursor replay, yields in batches, samples logs, and keeps the subscriber live', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const observation = bridge.subscribe()
    const observed = observation[Symbol.asyncIterator]()
    const records = Array.from({ length: 600 }, (_, index) => ({
      ...f.message,
      msgId: `buffered-${index}`,
      msgSeq: String(index + 1),
      sendType: 0,
      senderUid: 'friend',
      senderUin: '42',
      sendNickName: 'Friend',
    }))
    f.emitReceived(records)
    for (let index = 0; index < records.length; index++) await observed.next()
    bridge.unsubscribe(observation)

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const socket = new WebSocket(
      `ws://127.0.0.1:${server.address().port}/v1/events/ws?lastEventId=evicted-cursor`,
    )
    const frames: Array<{ id: string, event: { message?: { id?: string } } }> = []
    socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())))

    await once(socket, 'open')
    await vi.waitFor(() => expect(frames).toHaveLength(512), { timeout: 5_000 })
    expect(frames[0]?.event.message?.id).toBe('buffered-88')
    expect(frames.at(-1)?.event.message?.id).toBe('buffered-599')
    expect(socket.readyState).toBe(WebSocket.OPEN)
    expect(bridge.events.size).toBe(1)

    f.emitReceived([{
      ...f.message, msgId: 'after-replay', msgSeq: '601', sendType: 0,
      senderUid: 'friend', senderUin: '42', sendNickName: 'Friend',
    }])
    await vi.waitFor(() => expect(frames).toHaveLength(513))
    expect(frames.at(-1)?.event.message?.id).toBe('after-replay')
    const writes = consoleLog.mock.calls.filter(([message]) =>
      String(message).includes('WebSocket event write request='))
    // 512 replay frames are sampled at 1, 100, 200, 300, 400, 500 and 512;
    // the following live frame is intentionally logged normally.
    expect(writes).toHaveLength(8)

    socket.close()
    await once(socket, 'close')
    await vi.waitFor(() => expect(bridge.events.size).toBe(0))
  })


  it('can listen for WebSocket events on a separately configured address', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0, webSocketPort: 0 })
    await server.start()

    const httpAddress = server.address()
    const webSocketAddress = server.webSocketAddress()
    expect(webSocketAddress.port).not.toBe(httpAddress.port)
    await expect(fetch(`http://127.0.0.1:${webSocketAddress.port}/v1/events/ws`))
      .resolves.toMatchObject({ status: 426 })

    const socket = new WebSocket(`ws://127.0.0.1:${webSocketAddress.port}/v1/events/ws`)
    await once(socket, 'open')
    expect(bridge.events.size).toBe(1)
    socket.close()
    await once(socket, 'close')
    await vi.waitFor(() => expect(bridge.events.size).toBe(0))
  })

  it('serves only user-data media paths through the authenticated asset route', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    const root = await mkdtemp(join(tmpdir(), 'qqnt-media-asset-'))
    const path = join(root, 'preview.png')
    await writeFile(path, Buffer.from('preview'))
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: root })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`

    const response = await fetch(`${base}/files/asset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', range: 'bytes=1-4' },
      body: JSON.stringify({
        messageId: 'message', elementId: 'preview', chatType: 2, peerUid: 'group',
        kind: 'image', fileName: 'preview.png', filePath: path,
      }),
    })

    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 1-4/7')
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('revi')
    const denied = await fetch(`${base}/files/asset`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messageId: 'message', elementId: 'outside', chatType: 2, peerUid: 'group',
        kind: 'file', fileName: basename(process.execPath), filePath: process.execPath,
      }),
    })
    expect(denied.status).toBe(404)
    await rm(root, { recursive: true, force: true })
  })

  it('uses the Linux account config directory as a trusted media root when QQ omits userPath', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    const home = await mkdtemp(join(tmpdir(), 'qqnt-media-home-'))
    const root = join(home, '.config')
    const path = join(root, 'nt_data', 'Video', 'Thumb', 'preview.png')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, Buffer.from('preview'))
    vi.stubEnv('XDG_CONFIG_HOME', '')
    vi.stubEnv('HOME', home)
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`

    const response = await fetch(`${base}/files/asset`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messageId: 'message', elementId: 'preview', chatType: 2, peerUid: 'group',
        kind: 'image', fileName: 'preview.png', filePath: path,
      }),
    })
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('preview')

    const denied = await fetch(`${base}/files/asset`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messageId: 'message', elementId: 'outside', chatType: 2, peerUid: 'group',
        kind: 'file', fileName: basename(process.execPath), filePath: process.execPath,
      }),
    })
    expect(denied.status).toBe(404)
    await rm(home, { recursive: true, force: true })
  })

  it('serves only catalog-keyed reaction assets with byte ranges', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const open = vi.spyOn(bridge, 'openReactionResource').mockResolvedValue({
      stream: Readable.from(Buffer.from('bcd')), mimeType: 'image/png',
      size: 5, offset: 1, length: 3,
    })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`

    const response = await fetch(`${base}/reactions/asset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', range: 'bytes=1-3' },
      body: JSON.stringify({ reactionKey: '1:14', filePath: 'C:\\should-not-be-readable' }),
    })

    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 1-3/5')
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('bcd')
    expect(open).toHaveBeenCalledWith('1:14', { offset: 1, limit: 3 })
  })

  it('publishes reaction asset metadata without streaming the payload', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const resolve = vi.spyOn(bridge, 'resolveReactionAssetMeta').mockResolvedValue({
      size: 19787, version: 2057187757, mimeType: 'image/png', entry: '478/png/478.png', source: 'bundle',
    })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`

    const response = await fetch(`${base}/reactions/meta`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reactionKey: '1:478' }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      reactionKey: '1:478',
      size: 19787,
      version: 2057187757,
      mimeType: 'image/png',
      entry: '478/png/478.png',
      source: 'bundle',
    })
    expect(resolve).toHaveBeenCalledWith('1:478')

    resolve.mockResolvedValue(undefined)
    const missing = await fetch(`${base}/reactions/meta`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reactionKey: '1:999' }),
    })
    expect(missing.status).toBe(404)
  })

  it('serves sticker assets with byte ranges', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const open = vi.spyOn(bridge, 'openSticker').mockResolvedValue({
      stream: Readable.from(Buffer.from('abcdefgh')), mimeType: 'image/png', size: 8,
    })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`

    const response = await fetch(`${base}/stickers/asset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', range: 'bytes=2-5' },
      body: JSON.stringify({
        kind: 'favorite', resId: 'saved', path: '/saved/sticker.png', name: 'sticker.png', animated: false,
      }),
    })

    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 2-5/8')
    expect(response.headers.get('content-length')).toBe('4')
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('cdef')
    expect(open).toHaveBeenCalledOnce()
  })

  it('destroys the sticker source when the HTTP client abandons its response', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    let sourceClosed = false
    const source = new Readable({
      read() { this.push(Buffer.alloc(64 * 1024, 0x5a)) },
    })
    source.once('close', () => { sourceClosed = true })
    vi.spyOn(bridge, 'openSticker').mockResolvedValue({
      stream: source, mimeType: 'image/png', size: 16 * 1024 * 1024,
    })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/stickers/asset`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'favorite', resId: 'saved', path: '/saved/sticker.png', name: 'sticker.png', animated: false,
      }),
    })
    const reader = response.body!.getReader()
    await reader.read()
    await reader.cancel()

    await vi.waitFor(() => expect(sourceClosed).toBe(true))
  })

  it('serves a packet-resolved video direct URL and its expiry', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    try {
    const f = fixture()
    const sendPacket = vi.fn(async () => ({ rspbuffer: Buffer.from('video-response') }))
    Object.assign(f.msg, { sendSsoCmdReqByContend: sendPacket })
    const addon = packetAddonFixture()
    addon.encodeVideoDownloadRequest = vi.fn(() => ({
      command: 'OidbSvcTrpcTcp.0x11ea_200', payload: Buffer.from('video-request'),
    }))
    addon.decodeVideoDownloadResponse = vi.fn(() => ({
      url: 'https://media.example/domain.mp4?token=secret', ttlSeconds: 60, createdAt: 1_800_000_000,
    }))
    const bridge = new QQKernelBridge({ packetClient: { addon, now: () => 1_800_000_000_000 } })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/files/direct-url`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messageId: 'video-message', elementId: 'video-element', chatType: 2, peerUid: '1002974327',
        kind: 'file', fileName: 'clip.mp4', fileUuid: 'video-uuid', videoCodecFormat: 1,
      }),
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      url: 'https://media.example/domain.mp4?token=secret', expiresAt: 1_800_000_054_000,
    })
    expect(sendPacket).toHaveBeenCalledWith('OidbSvcTrpcTcp.0x11ea_200', Buffer.from('video-request'))
    } finally {
      Object.defineProperty(process, 'platform', { configurable: true, value: originalPlatform })
    }
  })

  it('serves an image direct URL through the xref-verified packet path', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    try {
    const f = fixture()
    const sendPacket = vi.fn(async () => ({ rspbuffer: Buffer.from('fetch-rkey-response') }))
    Object.assign(f.msg, { sendSsoCmdReqByContend: sendPacket })
    const addon: PacketAddon = {
      ...packetAddonFixture(),
      encodeFetchRkeyRequest: vi.fn(() => ({
        command: 'OidbSvcTrpcTcp.0x9067_202', payload: Buffer.from('fetch-rkey-request'),
      })),
      decodeFetchRkeyResponse: vi.fn(() => [{
        value: '&rkey=fresh-group', ttlSeconds: '3600', createdAt: 1_800_000_000, kind: 20,
      }]),
      refreshImageUrl: vi.fn((original, rkey) => {
        const url = new URL(original)
        url.searchParams.set('rkey', rkey.replace(/^&?rkey=/, ''))
        return url.toString()
      }),
    }
    const bridge = new QQKernelBridge({
      packetClient: { addon, now: () => 1_800_000_000_000 },
    })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1/files/direct-url`
    const response = await fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messageId: 'image-message', elementId: 'image-element', chatType: 2, peerUid: 'group',
        kind: 'image', fileName: 'image.jpg',
        originImageUrl: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=image&rkey=expired',
      }),
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=image&rkey=fresh-group',
      expiresAt: 1_800_003_570_000,
    })
    expect(sendPacket).toHaveBeenCalledWith(
      'OidbSvcTrpcTcp.0x9067_202', Buffer.from('fetch-rkey-request'),
    )
    expect(addon.installSendHook).toHaveBeenCalledOnce()

    const unsupported = await fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messageId: 'file-message', elementId: 'file-element', chatType: 2, peerUid: 'group',
        kind: 'file', fileName: 'document.bin',
      }),
    })
    expect(unsupported.status).toBe(404)
    expect(sendPacket).toHaveBeenCalledOnce()
    } finally {
      Object.defineProperty(process, 'platform', { configurable: true, value: originalPlatform })
    }
  })

  it('serves a direct URL for a merged-forward offline file with fileSubId and no file10MMd5', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    try {
      const f = fixture()
      const fileUuid = '0123456789abcdef0123456789abcdef_11111111-2222-3333-4444-555555555555'
      const fileSubId = 'D6EA-synthetic-offline-file-sub-id-token'
      f.msg.getMultiMsg.mockResolvedValueOnce({
        result: 0,
        errMsg: '',
        msgList: [{
          ...f.message,
          msgId: 'archived-offline-msg',
          chatType: 2,
          peerUid: '284840486',
          elements: [{
            elementType: 3,
            elementId: 'archived-offline-elem',
            fileElement: {
              fileName: 'slides.pptx',
              fileSize: '6519272',
              filePath: '',
              fileUuid,
              fileSubId,
              fileBizId: 3,
              fileMd5: '',
              fileSha: '',
              fileSha3: '',
              file10MMd5: '',
            },
          }],
        }],
      })
      const sendPacket = vi.fn(async () => ({ rspbuffer: Buffer.from('private-file-response') }))
      Object.assign(f.msg, { sendSsoCmdReqByContend: sendPacket })
      const addon = packetAddonFixture()
      addon.encodePrivateFileDownloadRequest = vi.fn(() => ({
        command: 'OidbSvcTrpcTcp.0xe37_1200', payload: Buffer.from('private-file-request'),
      }))
      addon.decodePrivateFileDownloadResponse = vi.fn(() => ({
        url: 'http://cdn.qq.example/qqdownloadftnv5?rkey=fresh&isthumb=0', ttlSeconds: 300, createdAt: 0,
      }))
      const bridge = new QQKernelBridge({ packetClient: { addon, now: () => 1_800_000_000_000 } })
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      await bridge.getDialogs()
      server = new QQBridgeServer(bridge, { port: 0 })
      await server.start()

      const base = `http://127.0.0.1:${server.address().port}`
      const bundleResponse = await fetch(`${base}/v1/messages/multi-forward`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: 'uid-1715311957', rootMessageId: 'merged-root-offline' }),
      })
      expect(bundleResponse.status).toBe(200)
      const bundleBody = await bundleResponse.json() as {
        messages: Array<{ parts: Array<{ type: string, media?: { locator: Record<string, unknown> } }> }>
      }
      const rawLocator = bundleBody.messages[0]!.parts[0]!.media!.locator
      expect(rawLocator).toMatchObject({
        chatType: 2, peerUid: '284840486', fileUuid, fileSubId, fileBizId: 3,
      })

      const rebasedResponse = await fetch(`${base}/v1/files/direct-url`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...rawLocator, chatType: 1, peerUid: 'uid-1715311957' }),
      })
      expect(rebasedResponse.status).toBe(200)
      await expect(rebasedResponse.json()).resolves.toEqual({
        url: 'http://cdn.qq.example/qqdownloadftnv5?rkey=fresh&isthumb=0',
        expiresAt: 1_800_000_270_000,
      })

      const unrebasedResponse = await fetch(`${base}/v1/files/direct-url`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(rawLocator),
      })
      expect(unrebasedResponse.status).toBe(200)
      expect(addon.encodePrivateFileDownloadRequest).toHaveBeenCalledOnce()
      expect(addon.encodePrivateFileDownloadRequest).toHaveBeenCalledWith('self', fileUuid, fileSubId)
      expect(addon.encodeGroupFileDownloadRequest).not.toHaveBeenCalled()
      expect(sendPacket).toHaveBeenCalledOnce()
      expect(sendPacket).toHaveBeenCalledWith('OidbSvcTrpcTcp.0xe37_1200', Buffer.from('private-file-request'))
    } finally {
      Object.defineProperty(process, 'platform', { configurable: true, value: originalPlatform })
    }
  })

  it('exposes native requests through the dedicated HTTP contract', async () => {
    const f = fixture()
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: [
      { friendUid: 'friend-uid', reqTime: '11', isInitiator: false, isDecide: false },
    ] })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1/requests`

    const listed = await fetch(`${base}?kind=friend`)
    expect(listed.status).toBe(200)
    const page = await listed.json() as { requests: Array<{ id: string, kind: string }> }
    expect(page.requests).toHaveLength(1)
    expect(page.requests[0].kind).toBe('friend')

    const resolved = await fetch(`${base}/${encodeURIComponent(page.requests[0].id)}/resolve`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'accept' }),
    })
    expect(resolved.status).toBe(200)
    await expect(resolved.json()).resolves.toMatchObject({ status: 'accepted' })
    expect(f.buddy.approvalFriendRequest).toHaveBeenCalledWith({ friendUid: 'friend-uid', reqTime: '11', accept: true })

    const repeated = await fetch(`${base}/${encodeURIComponent(page.requests[0].id)}/resolve`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'accept' }),
    })
    expect(repeated.status).toBe(200)
    const conflict = await fetch(`${base}/${encodeURIComponent(page.requests[0].id)}/resolve`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'reject' }),
    })
    expect(conflict.status).toBe(409)
    expect((await fetch(`${base}?kind=other`)).status).toBe(400)
    expect((await fetch(`${base}?limit=0`)).status).toBe(400)
    expect((await fetch(`${base}/missing/resolve`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'accept' }),
    })).status).toBe(404)
  })

  it('uses authenticated request boundary cursors across list mutations', async () => {
    const f = fixture()
    const buddies = [
      { friendUid: 'z1', reqTime: '1', isInitiator: false, isDecide: false },
      { friendUid: 'z2', reqTime: '2', isInitiator: false, isDecide: false },
    ]
    f.buddy.getBuddyReq.mockResolvedValue({ buddyReqs: buddies })
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1/requests`

    const firstResponse = await fetch(`${base}?kind=friend&limit=1`)
    const first = await firstResponse.json() as { requests: Array<{ id: string }>, nextCursor: string }
    expect(first.nextCursor).toBeTruthy()
    const allFirst = await fetch(`${base}?limit=1`)
    const allPage = await allFirst.json() as { nextCursor: string }
    expect((await fetch(`${base}?cursor=${encodeURIComponent(allPage.nextCursor)}`)).status).toBe(200)

    const inserted = Array.from({ length: 32 }, (_, index) => ({
      friendUid: `inserted-${index}`, reqTime: '0', isInitiator: false, isDecide: false,
    }))
    f.emitBuddyRequests([...inserted, ...buddies])
    const current = await (await fetch(`${base}?kind=friend&limit=500`)).json() as { requests: Array<{ id: string }> }
    const expected = current.requests.filter((request) => request.id > first.requests[0].id).map((request) => request.id)
    expect(current.requests.some((request) => request.id < first.requests[0].id)).toBe(true)
    const secondResponse = await fetch(`${base}?kind=friend&cursor=${encodeURIComponent(first.nextCursor)}&limit=500`)
    const second = await secondResponse.json() as { requests: Array<{ id: string }> }
    expect(second.requests.map((request) => request.id)).toEqual(expected)

    expect((await fetch(`${base}?kind=group-join&cursor=${encodeURIComponent(first.nextCursor)}`)).status).toBe(400)
    expect((await fetch(`${base}?kind=friend&cursor=malformed`)).status).toBe(400)
    const forged = `${first.nextCursor.slice(0, -1)}${first.nextCursor.endsWith('A') ? 'B' : 'A'}`
    expect((await fetch(`${base}?kind=friend&cursor=${encodeURIComponent(forged)}`)).status).toBe(400)
  })

  it('returns unavailable when no native request API exists', async () => {
    const f = fixture()
    delete (f.buddy as { getBuddyReq?: unknown }).getBuddyReq
    delete (f.group as { getSingleScreenNotifies?: unknown }).getSingleScreenNotifies
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/requests`)
    expect(response.status).toBe(503)
  })

  it('warns once per normalized slow HTTP route', async () => {
    const f = fixture()
    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-bridge-server-'))
    tempPaths.push(directory)
    const path = join(directory, 'slow.log')
    server = new QQBridgeServer(bridge, {
      port: 0,
      slowRequestThresholdMs: -1,
      slowRequestPath: path,
    })
    await server.start()
    const { port } = server.address()
    await fetch(`http://127.0.0.1:${port}/v1/status`)
    await fetch(`http://127.0.0.1:${port}/v1/status`)

    const lines = (await readFile(path, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0])).toMatchObject({
      route: '/v1/status',
      method: 'GET',
      status: 200,
      completed: true,
    })
  })

  describe('notification-mask endpoint', () => {
    it('updates the group mask and returns 200 on success', async () => {
      const f = fixture()
      const bridge = new QQKernelBridge()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      f.emitGroupList([{ groupCode: '1058754719', groupName: 'Bridge Test Group' }])
      f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.NOTIFY }])
      server = new QQBridgeServer(bridge, { port: 0 })
      await server.start()
      const endpoint = `http://127.0.0.1:${server.address().port}/v1/conversations/2/1058754719/notification-mask`

      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msgMask: GroupMsgMask.SHIELD }),
      })

      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({
        ok: true, chatType: 2, peerUin: '1058754719', msgMask: GroupMsgMask.SHIELD,
      })
      expect(f.group.setGroupMsgMask).toHaveBeenCalledWith('1058754719', GroupMsgMask.SHIELD)
      expect(bridge.getConversation('1058754719')).toMatchObject({ groupMsgMask: GroupMsgMask.SHIELD })
    })

    it('rejects an out-of-range msgMask with 400', async () => {
      const f = fixture()
      const bridge = new QQKernelBridge()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      server = new QQBridgeServer(bridge, { port: 0 })
      await server.start()
      const endpoint = `http://127.0.0.1:${server.address().port}/v1/conversations/2/1058754719/notification-mask`

      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msgMask: 7 }),
      })

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({ error: 'msgMask must be one of 0, 1, 2, 3, 4' })
      expect(f.group.setGroupMsgMask).not.toHaveBeenCalled()
    })

    it('rejects a non-group chatType with 400', async () => {
      const f = fixture()
      const bridge = new QQKernelBridge()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      server = new QQBridgeServer(bridge, { port: 0 })
      await server.start()
      const endpoint = `http://127.0.0.1:${server.address().port}/v1/conversations/1/1058754719/notification-mask`

      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msgMask: GroupMsgMask.SHIELD }),
      })

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({ error: 'notification mask is only supported for group conversations' })
      expect(f.group.setGroupMsgMask).not.toHaveBeenCalled()
    })

    it('maps a native setter failure to 502', async () => {
      const f = fixture()
      const bridge = new QQKernelBridge()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      f.emitGroupList([{ groupCode: '1058754719', groupName: 'Bridge Test Group' }])
      f.emitGroupMsgMasks([{ groupCode: '1058754719', msgMask: GroupMsgMask.NOTIFY }])
      f.group.setGroupMsgMask.mockResolvedValue({ result: -1, errMsg: 'denied' })
      server = new QQBridgeServer(bridge, { port: 0 })
      await server.start()
      const endpoint = `http://127.0.0.1:${server.address().port}/v1/conversations/2/1058754719/notification-mask`

      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msgMask: GroupMsgMask.SHIELD }),
      })

      expect(response.status).toBe(502)
      const body = await response.json() as { error: string }
      expect(body.error).toMatch(/setGroupMsgMask: denied/)
    })

    it('maps an unavailable native setter to 503', async () => {
      const f = fixture()
      const bridge = new QQKernelBridge()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      f.group.setGroupMsgMask = undefined as unknown as typeof f.group.setGroupMsgMask
      server = new QQBridgeServer(bridge, { port: 0 })
      await server.start()
      const endpoint = `http://127.0.0.1:${server.address().port}/v1/conversations/2/1058754719/notification-mask`

      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msgMask: GroupMsgMask.SHIELD }),
      })

      expect(response.status).toBe(503)
      const body = await response.json() as { error: string }
      expect(body.error).toMatch(/setGroupMsgMask/)
    })
  })

  describe('member-role endpoint', () => {
    it('promotes and demotes an encoded QQ member through the native API', async () => {
      const f = fixture()
      const bridge = new QQKernelBridge()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      server = new QQBridgeServer(bridge, { port: 0 })
      await server.start()
      const base = `http://127.0.0.1:${server.address().port}/v1/conversations/${encodeURIComponent('2:1058754719')}/members/${encodeURIComponent('member/opaque')}/role`

      const promote = await fetch(base, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'administrator' }),
      })
      const demote = await fetch(base, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'member' }),
      })

      expect(promote.status).toBe(200)
      await expect(promote.json()).resolves.toEqual({
        ok: true, conversationId: '2:1058754719', userId: 'member/opaque', role: 'administrator',
      })
      expect(demote.status).toBe(200)
      expect(f.group.modifyMemberRole).toHaveBeenNthCalledWith(1, '1058754719', 'member/opaque', 3)
      expect(f.group.modifyMemberRole).toHaveBeenNthCalledWith(2, '1058754719', 'member/opaque', 2)
    })

    it('rejects invalid roles before invoking QQ and maps native denial to 502', async () => {
      const f = fixture()
      const bridge = new QQKernelBridge()
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
      server = new QQBridgeServer(bridge, { port: 0 })
      await server.start()
      const endpoint = `http://127.0.0.1:${server.address().port}/v1/conversations/${encodeURIComponent('2:1058754719')}/members/member/role`

      const invalid = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'owner' }),
      })
      expect(invalid.status).toBe(400)
      expect(f.group.modifyMemberRole).not.toHaveBeenCalled()

      f.group.modifyMemberRole.mockResolvedValueOnce({ result: 120101005, errMsg: 'not owner' })
      const denied = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'administrator' }),
      })
      expect(denied.status).toBe(502)
      await expect(denied.json()).resolves.toEqual({
        error: 'modifyMemberRole: not owner (120101005)',
      })
    })
  })

  it('encodes SourceMsg snapshot and ori_msg_type end-to-end from HTTP reply manifest to PbSendMsg', async () => {
    const f = fixture()
    f.protocolSend.mockRestore()
    const sentPackets: Array<{ command: string, payload: Buffer }> = []
    const groupTarget: MsgRecord = {
      ...f.message,
      msgId: '987654321', msgSeq: '571', chatType: 2, peerUid: '1058754719', peerUin: '1058754719',
      senderUid: 'u_sender', senderUin: '1715311957', sendType: 0, msgTime: '1800000123',
      elements: [
        {
          elementType: 7, elementId: 'nested', replyElement: {
            replayMsgId: '1', sourceMsgTextElems: [], replyMsgRevokeType: 0,
            sourceMsgIsIncPic: false, sourceMsgExpired: false,
          },
        },
        { elementType: 1, elementId: 't1', textElement: { content: 'quoted caption' } },
        {
          elementType: 2, elementId: 'p1', picElement: {
            fileName: 'pic.png', fileSize: '42', picWidth: 10, picHeight: 10,
            md5HexStr: '0123456789abcdef0123456789abcdef', fileUuid: 'pic-uuid', fileSubId: '',
          },
        },
      ],
    }
    const sentRecord: MsgRecord = {
      ...f.message,
      msgId: 'sent-reply-572', msgSeq: '572', chatType: 2,
      peerUid: '1058754719', peerUin: '1058754719',
      senderUid: 'self', senderUin: '10000', sendType: 1, sendStatus: 2,
      msgTime: String(Math.floor(Date.now() / 1000)),
      elements: [
        {
          elementType: 7, elementId: 'r1', replyElement: {
            replayMsgId: '987654321', replayMsgSeq: '571',
            sourceMsgTextElems: [], replyMsgRevokeType: 0,
            sourceMsgIsIncPic: true, sourceMsgExpired: false,
          },
        },
        { elementType: 1, elementId: 't2', textElement: { content: 'reply via http' } },
      ],
    }
    f.msg.getMsgsByMsgId.mockResolvedValue({ result: 0, errMsg: '', msgList: [] })
    f.msg.getMsgsBySeqAndCount.mockImplementation(async (_peer, seq) => ({
      result: 0, errMsg: '',
      msgList: seq === '571' ? [groupTarget] : seq === '572' ? [sentRecord] : [],
    }))
    const sendPacket = vi.fn(async (command: string, payload: Buffer) => {
      sentPackets.push({ command, payload: Buffer.from(payload) })
      queueMicrotask(() => { f.emitSent(sentRecord) })
      return {
        result: 0, errMsg: '',
        rspbuffer: Buffer.from(toBinary(SendMessageResponseSchema, create(SendMessageResponseSchema, {
          result: 0, sendTime: 1800000200, sequence: 572n, clientSequence: 572n,
        }))),
      }
    })
    Object.assign(f.msg, { sendSsoCmdReqByContend: sendPacket })
    const bridge = new QQKernelBridge({ packetClient: { addon: packetAddonFixture() } })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.resolveConversation(2, '1058754719')
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()

    const manifest = Buffer.from(JSON.stringify({
      conversationId: '2:1058754719',
      replyToId: 'stale-group-msg',
      replyToSequence: '571',
      text: 'reply via http',
    })).toString('base64url')
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/messages`, {
      method: 'POST',
      headers: { 'x-qqnt-manifest': manifest },
      body: new Uint8Array(),
    })

    expect(response.status, await response.clone().text()).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      id: 'sent-reply-572',
      replyToId: '987654321',
    })
    expect(sentPackets).toHaveLength(1)
    expect(sentPackets[0]!.command).toBe('MessageSvc.PbSendMsg')
    const decoded = fromBinary(SendMessageRequestSchema, sentPackets[0]!.payload)
    const elems = decoded.body?.richText?.elements ?? []
    expect(elems).toHaveLength(2)
    expect(elems[0]?.source).toMatchObject({
      originalSequences: [571],
      senderUin: 1715311957n,
      time: 1800000123,
      flag: 0,
      reserve: {
        oriMsgType: 2,
        messageId: 987654321n,
        senderUid: 'u_sender',
        receiverUid: 'self',
      },
    })
    expect(elems[0]?.source?.elems.map((item) => item.text?.text)).toEqual([
      'quoted caption',
      '[图片]',
    ])
    expect(elems[1]?.text?.text).toBe('reply via http')
  })

  it('E2E: preserves leading mention on group reply over HTTP + WebSocket and attaches originRequestId when onRecvMsg races ahead of PbSendMsg', async () => {
    const f = fixture()
    f.protocolSend.mockRestore()
    const sentPackets: Array<{ command: string, payload: Buffer }> = []
    const nowSeconds = String(Math.floor(Date.now() / 1000))
    const quotedRecord: MsgRecord = {
      ...f.message,
      msgId: '7720867236045020740', msgSeq: '857686', chatType: 2,
      peerUid: '280405790', peerUin: '280405790', peerName: 'Koishi On Topic',
      senderUid: 'u_anillc', senderUin: '1684734774',
      sendMemberName: 'Anillc', sendNickName: 'Anillc', sendRemarkName: '',
      sendType: 0, sendStatus: 2, msgTime: String(Number(nowSeconds) - 600),
      elements: [{ elementType: 1, elementId: 'q1', textElement: { content: 'https://github.com/kevinlinxc/badapple-in-an-emoji' } }],
    }
    const echoedRecord: MsgRecord = {
      ...f.message,
      msgId: '7720869797315634216', msgSeq: '857688', chatType: 2,
      peerUid: '280405790', peerUin: '280405790', peerName: 'Koishi On Topic',
      senderUid: 'self', senderUin: '10000', sendType: 1, sendStatus: 2,
      msgTime: nowSeconds,
      elements: [
        {
          elementType: 7, elementId: 'r1', replyElement: {
            replayMsgId: '7720867236045020740', replayMsgSeq: '857686',
            sourceMsgTextElems: [], replyMsgRevokeType: 0,
            sourceMsgIsIncPic: false, sourceMsgExpired: false,
          },
        },
        {
          elementType: 1, elementId: 'm1', textElement: {
            content: '@橘宝', atType: 2, atUid: '3889004415', atTinyId: '', atNtUid: 'u__iTk3Im8Cl9xUyJ6bUuC1Q',
          },
        },
        { elementType: 1, elementId: 't1', textElement: { content: ' 做成一个我打开就能看的网页' } },
      ],
    }
    const rewrittenEchoRecord: MsgRecord = {
      ...echoedRecord,
      msgId: '7720870061950824812', msgSeq: '857689',
      elements: [
        echoedRecord.elements[0]!,
        { elementType: 1, elementId: 't2', textElement: { content: '做成一个我打开就能看的网页' } },
      ],
    }
    f.msg.getMsgsByMsgId.mockImplementation(async (_peer, ids) => ({
      result: 0, errMsg: '', msgList: ids.includes('7720867236045020740') ? [quotedRecord] : [],
    }))
    f.msg.getMsgsBySeqAndCount.mockResolvedValue({ result: 0, errMsg: '', msgList: [] })
    f.msg.getLatestDbMsgs.mockResolvedValue({ result: 0, errMsg: '', msgList: [] })

    let releaseSecondPacket!: () => void
    const sendPacket = vi.fn(async (command: string, payload: Buffer) => {
      const attempt = sentPackets.length + 1
      sentPackets.push({ command, payload: Buffer.from(payload) })
      if (attempt === 1) {
        queueMicrotask(() => void f.emitMessages([echoedRecord]))
        return {
          result: 0, errMsg: '',
          rspbuffer: Buffer.from(toBinary(SendMessageResponseSchema, create(SendMessageResponseSchema, {
            result: 0, sendTime: Number(nowSeconds), sequence: 857688n, clientSequence: 0n,
          }))),
        }
      }
      // 第二次发送模拟真实竞态：onRecvMsg 早于 PbSendMsg 回包到达且正文与期望不一致。
      queueMicrotask(() => void f.emitMessages([rewrittenEchoRecord]))
      await new Promise<void>((resolve) => { releaseSecondPacket = resolve })
      return {
        result: 0, errMsg: '',
        rspbuffer: Buffer.from(toBinary(SendMessageResponseSchema, create(SendMessageResponseSchema, {
          result: 0, sendTime: Number(nowSeconds), sequence: 857689n, clientSequence: 0n,
        }))),
      }
    })
    Object.assign(f.msg, { sendSsoCmdReqByContend: sendPacket })
    const bridge = new QQKernelBridge({ packetClient: { addon: packetAddonFixture() } })
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    await bridge.resolveConversation(2, '280405790')
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/events/ws`)
    await once(socket, 'open')
    const receiveFrame = () => new Promise<{
      event: { type: string, message?: { id: string, msgSeq?: string, originRequestId?: string, parts?: Array<{ type: string, text?: string }> } }
    }>((resolve) => {
      socket.once('message', (raw) => resolve(JSON.parse(raw.toString())))
    })

    try {
      const firstFramePromise = receiveFrame()
      const firstManifest = Buffer.from(JSON.stringify({
        conversationId: '2:280405790',
        replyToId: '7720867236045020740',
        replyToSequence: '857686',
        originRequestId: 'http-reply-mention-857688',
        parts: [{
          type: 'text',
          text: '@橘宝 做成一个我打开就能看的网页',
          entities: [{ type: 'mention', offset: 0, length: 3, userId: 'u__iTk3Im8Cl9xUyJ6bUuC1Q', numericId: '3889004415' }],
        }],
      })).toString('base64url')
      const firstResponse = await fetch(`${base}/messages`, {
        method: 'POST',
        headers: { 'x-qqnt-manifest': firstManifest },
        body: new Uint8Array(),
      })
      expect(firstResponse.status, await firstResponse.clone().text()).toBe(200)
      await expect(firstResponse.json()).resolves.toMatchObject({
        id: '7720869797315634216',
        msgSeq: '857688',
        replyToId: '7720867236045020740',
        originRequestId: 'http-reply-mention-857688',
      })
      const firstFrame = await firstFramePromise
      expect(firstFrame.event).toMatchObject({
        type: 'message',
        message: {
          id: '7720869797315634216',
          originRequestId: 'http-reply-mention-857688',
        },
      })

      const decoded = fromBinary(SendMessageRequestSchema, sentPackets[0]!.payload)
      const elems = decoded.body?.richText?.elements ?? []
      expect(elems).toHaveLength(4)
      expect(elems[0]?.source?.originalSequences).toEqual([857686])
      expect(elems[1]?.text?.text).toBe('@Anillc ')
      expect(fromBinary(MentionExtraSchema, elems[1]!.text!.mention)).toMatchObject({
        type: 2, uin: 0, field5: 0, uid: 'u_anillc',
      })
      expect(elems[2]?.text?.text).toBe('@橘宝')
      expect(fromBinary(MentionExtraSchema, elems[2]!.text!.mention)).toMatchObject({
        type: 2, uin: 3889004415, field5: 0, uid: 'u__iTk3Im8Cl9xUyJ6bUuC1Q',
      })
      expect(elems[3]?.text?.text).toBe(' 做成一个我打开就能看的网页')

      const secondFramePromise = receiveFrame()
      const secondManifest = Buffer.from(JSON.stringify({
        conversationId: '2:280405790',
        replyToId: '7720867236045020740',
        replyToSequence: '857686',
        originRequestId: 'http-reply-mention-857689',
        parts: [{
          type: 'text',
          text: '@橘宝 做成一个我打开就能看的网页',
          entities: [{ type: 'mention', offset: 0, length: 3, userId: 'u__iTk3Im8Cl9xUyJ6bUuC1Q', numericId: '3889004415' }],
        }],
      })).toString('base64url')
      const secondResponsePromise = fetch(`${base}/messages`, {
        method: 'POST',
        headers: { 'x-qqnt-manifest': secondManifest },
        body: new Uint8Array(),
      })
      await vi.waitFor(() => expect(releaseSecondPacket).toBeTypeOf('function'))
      await new Promise((resolve) => setTimeout(resolve, 25))
      releaseSecondPacket()

      const [secondResponse, secondFrame] = await Promise.all([secondResponsePromise, secondFramePromise])
      expect(secondResponse.status, await secondResponse.clone().text()).toBe(200)
      await expect(secondResponse.json()).resolves.toMatchObject({
        id: '7720870061950824812',
        msgSeq: '857689',
        originRequestId: 'http-reply-mention-857689',
      })
      expect(secondFrame.event).toMatchObject({
        type: 'message',
        message: {
          id: '7720870061950824812',
          originRequestId: 'http-reply-mention-857689',
        },
      })
    } finally {
      socket.close()
      await once(socket, 'close')
    }
  })

  it('sends favorite stickers end-to-end over HTTP with passive digest warming, fast-upload skip, file-cache Highway reuse, and picSubType prepare', async () => {
    const f = fixture()
    f.imageUpload.mockRestore()
    f.protocolSend.mockRestore()

    const directory = await mkdtemp(join(tmpdir(), 'qqnt-e2e-fav-sticker-'))
    tempPaths.push(directory)
    const digestDir = join(directory, 'digest')
    const fileCacheDir = join(directory, 'cache')

    const gifBytes = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x00, 0x30, 0x00,
      0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x2c,
      0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x30, 0x00, 0x00, 0x02,
      0x02, 0x44, 0x01, 0x00, 0x3b,
    ])
    const md5 = createHash('md5').update(gifBytes).digest('hex')
    const sha1 = createHash('sha1').update(gifBytes).digest('hex')

    let cdnHits = 0
    const cdnServer = createServer((_request, response) => {
      cdnHits++
      response.writeHead(200, {
        'content-type': 'image/gif',
        'content-length': String(gifBytes.length),
      })
      response.end(gifBytes)
    })
    const highwayBodies: Buffer[] = []
    const highwayServer = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      request.on('end', () => {
        const frame = Buffer.concat(chunks)
        const headLength = frame.readUInt32BE(1)
        const bodyLength = frame.readUInt32BE(5)
        highwayBodies.push(frame.subarray(9 + headLength, 9 + headLength + bodyLength))
        const okFrame = Buffer.alloc(10)
        okFrame[0] = 0x28
        okFrame[9] = 0x29
        response.writeHead(200)
        response.end(okFrame)
      })
    })
    await new Promise<void>((resolve) => cdnServer.listen(0, '127.0.0.1', resolve))
    await new Promise<void>((resolve) => highwayServer.listen(0, '127.0.0.1', resolve))

    try {
      const cdnPort = (cdnServer.address() as { port: number }).port
      const highwayPort = (highwayServer.address() as { port: number }).port
      let nextMode: 'fast' | 'highway' = 'fast'
      let sendSeq = 700
      const sentBySeq = new Map<string, MsgRecord>()
      const imageRequests: Array<{ command: string, picType?: number, subtype?: number, md5?: string, sha1?: string }> = []
      f.msg.getMsgsBySeqAndCount.mockImplementation(async (_peer, seq) => ({
        result: 0, errMsg: '', msgList: sentBySeq.has(seq) ? [sentBySeq.get(seq)!] : [],
      }))

      const sendPacket = vi.fn(async (command: string, payload: Buffer) => {
        if (command === 'OidbSvcTrpcTcp.0x11c4_100') {
          const envelope = fromBinary(OidbEnvelopeSchema, payload)
          const decoded = fromBinary(ImageUploadRequestSchema, envelope.body)
          const fileInfo = decoded.upload?.file?.info
          imageRequests.push({
            command,
            picType: fileInfo?.type?.picType,
            subtype: decoded.upload?.message?.picture?.subtype,
            md5: fileInfo?.md5,
            sha1: fileInfo?.sha1,
          })
          const msgInfoBody = toBinary(ImageMsgInfoBodySchema, create(ImageMsgInfoBodySchema, {
            index: { fileUuid: `fav-uuid-${imageRequests.length}` },
          }))
          const msgInfo = toBinary(ImageMsgInfoSchema, create(ImageMsgInfoSchema, { bodies: [msgInfoBody] }))
          const body = toBinary(ImageUploadResponseSchema, create(ImageUploadResponseSchema, {
            head: { code: 0, message: '' },
            upload: {
              ukey: nextMode === 'highway' ? `ukey-${imageRequests.length}` : '',
              addresses: nextMode === 'highway' ? [{ host: 0x0100007f, port: highwayPort }] : [],
              msgInfo,
            },
          }))
          return {
            result: 0,
            errMsg: '',
            rspbuffer: Buffer.from(toBinary(OidbEnvelopeSchema, create(OidbEnvelopeSchema, {
              command: 0x11c4, subCommand: 100, body,
            }))),
          }
        }
        if (command === 'HttpConn.0x6ff_501') {
          return {
            result: 0,
            errMsg: '',
            rspbuffer: Buffer.from(toBinary(HttpConnResponseSchema, create(HttpConnResponseSchema, {
              session: {
                ticket: Buffer.from('e2e-highway-ticket'),
                serverGroups: [{ kind: 1, addresses: [{ host: 0x0100007f, port: highwayPort }] }],
              },
            }))),
          }
        }
        if (command === 'MessageSvc.PbSendMsg') {
          const seq = ++sendSeq
          const nowSeconds = Math.floor(Date.now() / 1000)
          const sentRecord: MsgRecord = {
            ...f.message,
            msgId: `fav-msg-${seq}`,
            msgSeq: String(seq),
            chatType: 2,
            peerUid: '1058754719',
            peerUin: '1058754719',
            senderUid: 'self',
            senderUin: '10000',
            sendType: 1,
            sendStatus: 2,
            msgTime: String(nowSeconds),
            elements: [{
              elementType: 2,
              elementId: `pic-${seq}`,
              picElement: {
                fileName: `${md5}.gif`,
                fileSize: String(gifBytes.length),
                picWidth: 64,
                picHeight: 48,
                md5HexStr: md5,
                fileUuid: `fav-uuid-${imageRequests.length}`,
                fileSubId: '',
                picSubType: 1,
              },
            }],
          }
          sentBySeq.set(String(seq), sentRecord)
          queueMicrotask(() => { f.emitSent(sentRecord) })
          return {
            result: 0,
            errMsg: '',
            rspbuffer: Buffer.from(toBinary(SendMessageResponseSchema, create(SendMessageResponseSchema, {
              result: 0, sendTime: nowSeconds, sequence: BigInt(seq), clientSequence: BigInt(seq),
            }))),
          }
        }
        throw new Error(`unexpected packet command: ${command}`)
      })
      Object.assign(f.msg, { sendSsoCmdReqByContend: sendPacket })

      const bridge = new QQKernelBridge({
        packetClient: { addon: packetAddonFixture() },
        favoriteStickerDigestCacheDir: digestDir,
        favoriteStickerFileCacheDir: fileCacheDir,
      })
      bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
      await bridge.resolveConversation(2, '1058754719')
      server = new QQBridgeServer(bridge, { port: 0 })
      await server.start()
      const base = `http://127.0.0.1:${server.address().port}/v1`

      const reference: Extract<QQStickerReference, { kind: 'favorite' }> = {
        kind: 'favorite',
        resId: `${md5}.gif`,
        md5,
        name: `${md5}.gif`,
        url: `http://127.0.0.1:${cdnPort}/fav.gif`,
        animated: true,
      }

      // 1) 通过 /v1/stickers/asset 完整预览收藏表情：CDN 请求 1 次并被动预热摘要缓存。
      const assetResponse = await fetch(`${base}/stickers/asset`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(reference),
      })
      expect(assetResponse.status).toBe(200)
      expect(Buffer.from(await assetResponse.arrayBuffer())).toEqual(gifBytes)
      expect(cdnHits).toBe(1)

      const sendViaHttp = async () => {
        const manifest = Buffer.from(JSON.stringify({
          conversationId: '2:1058754719',
          sticker: reference,
        })).toString('base64url')
        const response = await fetch(`${base}/messages`, {
          method: 'POST',
          headers: { 'x-qqnt-manifest': manifest },
          body: new Uint8Array(),
        })
        expect(response.status, await response.clone().text()).toBe(200)
        return await response.json() as { id: string }
      }

      // 2) 秒传命中：直接复用预热摘要，既不回源 CDN 也不走 Highway。
      nextMode = 'fast'
      const fastSent = await sendViaHttp()
      expect(fastSent.id).toBe('fav-msg-701')
      expect(cdnHits).toBe(1)
      expect(highwayBodies).toHaveLength(0)
      expect(imageRequests[0]).toEqual({
        command: 'OidbSvcTrpcTcp.0x11c4_100',
        picType: 2000,
        subtype: 1,
        md5: md5.toUpperCase(),
        sha1: sha1.toUpperCase(),
      })

      // 3) 首次 Highway 未命中：按需拉取 CDN 并存入本地有界缓存，再上传至 Highway。
      nextMode = 'highway'
      const firstHighwaySent = await sendViaHttp()
      expect(firstHighwaySent.id).toBe('fav-msg-702')
      expect(cdnHits).toBe(2)
      expect(highwayBodies).toHaveLength(1)
      expect(highwayBodies[0]).toEqual(gifBytes)

      // 4) 再次 Highway 未命中：直接读取本地有界文件缓存上传，不再回源 CDN。
      const secondHighwaySent = await sendViaHttp()
      expect(secondHighwaySent.id).toBe('fav-msg-703')
      expect(cdnHits).toBe(2)
      expect(highwayBodies).toHaveLength(2)
      expect(highwayBodies[1]).toEqual(gifBytes)

      // 5) /v1/uploads/prepare 透传 picSubType=1 与 MIME 推导的 picType=2000。
      nextMode = 'fast'
      const prepareResponse = await fetch(`${base}/uploads/prepare`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          conversationId: '2:1058754719',
          media: {
            kind: 'image',
            name: 'probe.bin',
            mimeType: 'image/gif',
            size: gifBytes.length,
            md5,
            sha1,
            width: 64,
            height: 48,
            picSubType: 1,
          },
        }),
      })
      expect(prepareResponse.status, await prepareResponse.clone().text()).toBe(200)
      await expect(prepareResponse.json()).resolves.toMatchObject({
        prepared: { kind: 'image', fileUuid: 'fav-uuid-4' },
      })
      expect(imageRequests[3]).toMatchObject({ picType: 2000, subtype: 1 })
    } finally {
      await new Promise<void>((resolve) => cdnServer.close(() => resolve()))
      await new Promise<void>((resolve) => highwayServer.close(() => resolve()))
    }
  })

  it('keeps distinct confirmed msgIds and origins over HTTP + WebSocket when sequence poll sees the previous text message first', async () => {
    const f = fixture()
    const directory = await mkdtemp(join(tmpdir(), 'qqnt-http-poll-seq-'))
    tempPaths.push(directory)
    const sourcePath = join(directory, 'fav.png')
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const stickerMd5 = createHash('md5').update(png).digest('hex')
    await writeFile(sourcePath, png)
    f.recent.getRecentContactInfos.mockResolvedValue({
      result: 0, errMsg: '', relation: [{
        chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
        remark: '', avatarUrl: '', unreadCnt: '0', msgId: 'top-msg', msgTime: '1796061880',
        senderUid: 'self', senderUin: '10000', abstractContent: [],
      }],
    })
    const nowSeconds = String(Math.floor(Date.now() / 1000))
    const textRecord: MsgRecord = {
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: '7718688378148548678', msgSeq: '2698073', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{ elementType: 1, elementId: 't1', textElement: { content: '突然想转起来打一把' } }],
    }
    const stickerRecord: MsgRecord = {
      ...f.message,
      chatType: 2, peerUid: '1002974327', peerUin: '1002974327', peerName: 'Test Group',
      msgId: '7718688387502956639', msgSeq: '2698074', msgTime: nowSeconds,
      sendType: 1, senderUid: 'self', senderUin: '10000', sendStatus: 2,
      elements: [{
        elementType: 2, elementId: 'p1', picElement: {
          fileName: 'fav.png', fileSize: String(png.length), picWidth: 1, picHeight: 1,
          md5HexStr: stickerMd5, fileUuid: 'http-fav-2698074', fileSubId: '', picSubType: 1,
        },
      }],
    }
    f.protocolSend.mockImplementationOnce(async () => {
      queueMicrotask(() => void f.emitMessages([textRecord]))
      return { sequence: 2698073n, clientSequence: 0n, sendTime: Number(nowSeconds) }
    })
    f.imageUpload.mockResolvedValueOnce({
      fileUuid: 'http-fav-2698074', ipv4s: [], msgInfo: Buffer.from('msg-info'), msgInfoBodies: [],
    })
    f.protocolSend.mockResolvedValueOnce({ sequence: 2698074n, clientSequence: 0n, sendTime: Number(nowSeconds) })
    let pollAttempted!: () => void
    const pollSeen = new Promise<void>((resolve) => { pollAttempted = resolve })
    f.msg.getMsgsBySeqAndCount.mockResolvedValue({ result: 0, errMsg: '', msgList: [textRecord] })
    f.msg.getLatestDbMsgs.mockImplementation(async () => {
      pollAttempted()
      return { result: 0, errMsg: '', msgList: [textRecord] }
    })

    const bridge = new QQKernelBridge()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: directory })
    await bridge.getDialogs()
    server = new QQBridgeServer(bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`
    const socket = new WebSocket(`${base.replace('http:', 'ws:')}/events/ws`)
    await once(socket, 'open')

    const receiveFrame = () => new Promise<{
      event: { type: string, message?: { id: string, msgSeq?: string, originRequestId?: string } }
    }>((resolve) => {
      socket.once('message', (raw) => resolve(JSON.parse(raw.toString())))
    })

    try {
      const firstFramePromise = receiveFrame()
      const textResp = await fetch(`${base}/messages`, {
        method: 'POST',
        headers: {
          'x-qqnt-manifest': Buffer.from(JSON.stringify({
            conversationId: '1002974327',
            text: '突然想转起来打一把',
            originRequestId: 'http-text-2698073',
          })).toString('base64url'),
        },
        body: new Uint8Array(),
      })
      expect(textResp.status).toBe(200)
      await expect(textResp.json()).resolves.toMatchObject({
        id: '7718688378148548678', msgSeq: '2698073', originRequestId: 'http-text-2698073',
      })
      const firstFrame = await firstFramePromise
      expect(firstFrame.event).toMatchObject({
        type: 'message',
        message: { id: '7718688378148548678', originRequestId: 'http-text-2698073' },
      })

      const secondFramePromise = receiveFrame()
      const stickerRespPromise = fetch(`${base}/messages`, {
        method: 'POST',
        headers: {
          'x-qqnt-manifest': Buffer.from(JSON.stringify({
            conversationId: '1002974327',
            originRequestId: 'http-sticker-2698074',
            sticker: {
              kind: 'favorite', resId: 'http-fav-2698074', path: sourcePath, name: 'fav.png',
              width: 1, height: 1, animated: false,
            },
          })).toString('base64url'),
        },
        body: new Uint8Array(),
      })
      let httpResolvedEarly = false
      void stickerRespPromise.then(() => { httpResolvedEarly = true })

      await pollSeen
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(httpResolvedEarly).toBe(false)

      await f.emitMessages([stickerRecord])
      const stickerResp = await stickerRespPromise
      expect(stickerResp.status).toBe(200)
      await expect(stickerResp.json()).resolves.toMatchObject({
        id: '7718688387502956639', msgSeq: '2698074', originRequestId: 'http-sticker-2698074',
      })
      const secondFrame = await secondFramePromise
      expect(secondFrame.event).toMatchObject({
        type: 'message',
        message: { id: '7718688387502956639', originRequestId: 'http-sticker-2698074' },
      })
    } finally {
      socket.close()
      await once(socket, 'close')
      bridge.detach()
    }
  })
})

describe('protocol v37 sync APIs', () => {
  function attachWithListeners() {
    const f = fixture()
    let recentHandlers: Record<string, (...args: any[]) => void> = {}
    let msgHandlers: Record<string, (...args: any[]) => void> = {}
    let buddyHandlers: Record<string, (...args: any[]) => void> = {}
    const origAddMsg = f.msg.addKernelMsgListener
    f.msg.addKernelMsgListener = vi.fn((listener: any) => {
      msgHandlers = listener.handlers ?? listener
      return origAddMsg(listener)
    })
    const origAddBuddy = f.buddy.addKernelBuddyListener
    f.buddy.addKernelBuddyListener = vi.fn((listener: any) => {
      buddyHandlers = listener.handlers ?? listener
      return origAddBuddy(listener)
    })
    ;(f.recent as Record<string, unknown>).addKernelRecentContactListener = vi.fn((listener: any) => {
      recentHandlers = listener.handlers ?? listener
      return 'recent-listener'
    })
    const bridge = new QQKernelBridge()
    const events: QQEvent[] = []
    const queue = bridge.subscribe()
    const draining = (async () => {
      for await (const event of queue) events.push(event)
    })()
    bridge.attach(f.kernel, f.session, { selfUin: '10000', selfUid: 'self', userPath: '/tmp' })
    return {
      f, bridge, events,
      get recentHandlers() { return recentHandlers },
      get msgHandlers() { return msgHandlers },
      get buddyHandlers() { return buddyHandlers },
      async cleanup() {
        bridge.detach()
        bridge.unsubscribe(queue)
        await draining.catch(() => {})
      },
    }
  }

  it('expands nestedChangedList, emits partial reads, mentions, drafts, masks, and block events', async () => {
    const ctx = attachWithListeners()
    try {
      ctx.f.emitGroupList([{ groupCode: '2001', groupName: 'Nested Group' }])
      ctx.f.emitGroupMsgMasks([{ groupCode: '2001', msgMask: GroupMsgMask.ASSISTANT }])

      // Group assistant container (chatType 7) wraps nestedChangedList
      ctx.recentHandlers.onRecentContactListChanged?.({
        changedList: [{
          chatType: 7, peerUid: 'group-helper', peerUin: '', peerName: '群助手', remark: '', avatarUrl: '',
          unreadCnt: '1', msgId: '',
          nestedChangedList: [{
            chatType: 2, peerUid: '2001', peerUin: '2001', peerName: 'Nested Group', remark: '', avatarUrl: '',
            unreadCnt: '10', msgId: 'm10', msgSeq: '10', msgTime: '1700000010',
            topFlag: 1, topFlagTime: '1700000005', unreadFlag: '1', atType: 2,
          }],
        }],
      })
      expect(ctx.bridge.getConversation('2001')).toMatchObject({
        unreadCount: 10, pinned: true, pinnedAt: 1700000005, unreadMark: true,
        unreadMentions: { count: 1 },
      })

      // Partial read via onContactUnreadCntUpdate (10 -> 4)
      ctx.msgHandlers.onContactUnreadCntUpdate?.(new Map([[2, new Map([['2001', {
        peer: { chatType: 2, peerUid: '2001', guildId: '' },
        show_unread_cnt: { type: 1, cnt: 4 },
        atme_unread_cnt: { type: 1, cnt: 2 },
      }]])]]))
      await vi.waitFor(() => expect(ctx.events.some((e) => e.type === 'read' && e.unreadCount === 4)).toBe(true))

      // MsgBox mentions carry messageSequences
      ctx.msgHandlers.onMsgBoxChanged?.([{
        contact: { chatType: 2, peerUid: '2001', guildId: '' },
        listOfSpecificEventTypeInfosInMsgBox: [
          { eventTypeInMsgBox: 1, msgInfos: [{ msgSeq: '8', msgTime: '1700000008' }] },
          { eventTypeInMsgBox: 2, msgInfos: [{ msgSeq: '9', msgTime: '1700000009' }] },
        ],
      }])
      await vi.waitFor(() => expect(ctx.events.some((e) =>
        e.type === 'conversation-state' && e.patch.unreadMentions?.messageSequences?.join(',') === '8,9')).toBe(true))

      // Draft update
      ctx.msgHandlers.onDraftUpdate?.({ chatType: 2, peerUid: '2001' }, [
        { elementType: 7, elementId: '', replyElement: { replayMsgId: '0', replayMsgSeq: '9', sourceMsgTextElems: [], replyMsgRevokeType: 0, sourceMsgIsIncPic: false, sourceMsgExpired: false } },
        { elementType: 1, elementId: '', textElement: { content: 'hello draft' } },
      ], '1700000020')
      await vi.waitFor(() => expect(ctx.events.some((e) =>
        e.type === 'conversation-state' && e.patch.draft?.text === 'hello draft' && e.patch.draft?.replyToSeq === '9')).toBe(true))

      // Group mask change emits conversation-state after initial snapshot
      ctx.f.emitGroupMsgMasks([{ groupCode: '2001', msgMask: GroupMsgMask.RECEIVE }])
      await vi.waitFor(() => expect(ctx.events.some((e) =>
        e.type === 'conversation-state' && e.patch.groupMsgMask === GroupMsgMask.RECEIVE)).toBe(true))

      // Block change emits block event
      ctx.buddyHandlers.onBlockChanged?.(new Map([['uid-bad', true]]))
      await vi.waitFor(() => expect(ctx.events.some((e) =>
        e.type === 'block' && e.userId === 'uid-bad' && e.blocked === true)).toBe(true))
    } finally {
      await ctx.cleanup()
    }
  })

  it('preserves remaining unreadCount on partial markRead and calls setMsgRead for markAll', async () => {
    const ctx = attachWithListeners()
    try {
      const setMsgRead = vi.fn(async () => ({ result: 0, errMsg: 'ok' }))
      const getBox = vi.fn(async () => ({
        result: 0,
        errMsg: 'ok',
        contactMsgBoxInfos: [{
          contact: { chatType: 2, peerUid: '3001', guildId: '' },
          unreadCnt: '3',
          firstUnreadMsgInfo: { msgSeq: '8', msgTime: '1700000008' },
        }],
      }))
      ;(ctx.f.msg as Record<string, unknown>).setMsgRead = setMsgRead
      ;(ctx.f.msg as Record<string, unknown>).getABatchOfContactMsgBoxInfo = getBox
      ctx.recentHandlers.onRecentContactListChanged?.({
        changedList: [{
          chatType: 2, peerUid: '3001', peerUin: '3001', peerName: 'G', remark: '', avatarUrl: '',
          unreadCnt: '10', msgId: 'm10', msgSeq: '10', msgTime: '1700000010',
        }],
      })
      const conv = ctx.bridge.getConversation('3001')
      const partial = await ctx.bridge.markRead(conv, { messageId: 'm7' })
      expect(partial).toMatchObject({ ok: true, unreadCount: 3, readMessageId: 'm7', firstUnread: { msgSeq: '8' } })
      expect(ctx.bridge.getConversation('3001').unreadCount).toBe(3)

      const all = await ctx.bridge.markRead(conv, { markAll: true })
      expect(setMsgRead).toHaveBeenCalledTimes(1)
      expect(all).toMatchObject({ ok: true, unreadCount: 0, firstUnread: null })
      expect(ctx.bridge.getConversation('3001').unreadCount).toBe(0)
    } finally {
      await ctx.cleanup()
    }
  })

  it('serves v37 state, blocked-users, folders CRUD, and favorite-stickers-changed', async () => {
    const ctx = attachWithListeners()
    let categories = [
      { categoryId: 0, categroyName: '我的好友', buddyList: [{ uid: 'u1', uin: '101', nick: 'A', remark: '', avatarUrl: '', isMsgDisturb: false, isBlock: true }] },
      { categoryId: 1, categroyName: '同事', buddyList: [{ uid: 'u2', uin: '102', nick: 'B', remark: '', avatarUrl: '', isMsgDisturb: true }] },
    ]
    ctx.f.buddy.getBuddyList = vi.fn(async () => {
      queueMicrotask(() => ctx.buddyHandlers.onBuddyListChange?.(categories))
      return { result: 0, errMsg: 'ok' }
    })
    const setMsgNotify = vi.fn(async () => ({ result: 0, errMsg: 'ok' }))
    const setContactListTop = vi.fn(async () => ({ result: 0, errMsg: 'ok' }))
    const setMarkUnreadFlag = vi.fn(async () => ({ result: 0, errMsg: 'ok' }))
    const setDraft = vi.fn(async () => ({ result: 0, errMsg: 'ok' }))
    const deleteDraft = vi.fn(async () => ({ result: 0, errMsg: 'ok' }))
    const addCategory = vi.fn(async (name: string) => {
      categories = [...categories, { categoryId: 2, categroyName: name, buddyList: [] }]
      return { result: 0, errMsg: 'ok' }
    })
    const renameCategory = vi.fn(async (id: number, name: string) => {
      categories = categories.map((c) => c.categoryId === id ? { ...c, categroyName: name } : c)
      return { result: 0, errMsg: 'ok' }
    })
    const delCategory = vi.fn(async (id: number) => {
      const removed = categories.find((c) => c.categoryId === id)
      categories = categories.filter((c) => c.categoryId !== id)
      if (removed) categories[0]!.buddyList.push(...removed.buddyList)
      return { result: 0, errMsg: 'ok' }
    })
    const resortCategory = vi.fn(async (items: Array<{ categoryId: number }>) => {
      const byId = new Map(categories.map((c) => [c.categoryId, c]))
      categories = items.map((i) => byId.get(i.categoryId)!).filter(Boolean)
      return { result: 0, errMsg: 'ok' }
    })
    const setBatchBuddyCategory = vi.fn(async (uids: string[], targetId: number) => {
      const moving = categories.flatMap((c) => c.buddyList.filter((b) => uids.includes(b.uid)))
      categories = categories.map((c) => ({
        ...c,
        buddyList: c.categoryId === targetId
          ? [...c.buddyList.filter((b) => !uids.includes(b.uid)), ...moving]
          : c.buddyList.filter((b) => !uids.includes(b.uid)),
      }))
      return { result: 0, errMsg: 'ok' }
    })
    Object.assign(ctx.f.buddy, { setMsgNotify, addCategory, renameCategory, delCategory, resortCategory, setBatchBuddyCategory })
    Object.assign(ctx.f.recent, { setContactListTop })
    Object.assign(ctx.f.msg, { setMarkUnreadFlag, setDraft, deleteDraft })

    const server = new QQBridgeServer(ctx.bridge, { port: 0 })
    await server.start()
    const base = `http://127.0.0.1:${server.address().port}/v1`
    try {
      await expect(fetch(`${base}/blocked-users`).then((r) => r.json())).resolves.toEqual({ userIds: ['u1'] })
      await expect(fetch(`${base}/folders`).then((r) => r.json())).resolves.toMatchObject({
        folders: [
          { id: '0', title: '我的好友', memberIds: ['u1'], system: true },
          { id: '1', title: '同事', memberIds: ['u2'] },
        ],
      })

      const created = await fetch(`${base}/folders`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '朋友', memberIds: ['u1'] }),
      }).then((r) => r.json())
      expect(created.folder).toMatchObject({ id: '2', title: '朋友', memberIds: ['u1'] })

      const updated = await fetch(`${base}/folders/2`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '挚友', memberIds: ['u1'] }),
      }).then((r) => r.json())
      expect(updated.folder).toMatchObject({ id: '2', title: '挚友' })

      expect((await fetch(`${base}/folders/reorder`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ folderIds: ['2', '0', '1'] }),
      })).status).toBe(200)
      expect(resortCategory).toHaveBeenCalledTimes(1)

      expect((await fetch(`${base}/folders/0`, { method: 'DELETE' })).status).toBe(400)
      expect((await fetch(`${base}/folders/2`, { method: 'DELETE' })).status).toBe(200)

      const stateResp = await fetch(`${base}/conversations/u1/state`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ muted: true, pinned: true, unreadMark: true, draft: { text: 'hi' } }),
      })
      expect(stateResp.status).toBe(200)
      expect(setMsgNotify).toHaveBeenCalledWith('u1', true)
      expect(setContactListTop).toHaveBeenCalledWith(true, [expect.objectContaining({ chatType: 1, uid: 'u1' })])
      expect(setMarkUnreadFlag).toHaveBeenCalledWith({ chatType: 1, peerUid: 'u1', guildId: '' }, true)
      expect(setDraft).toHaveBeenCalledTimes(1)

      expect((await fetch(`${base}/conversations/u1/state`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ draft: null }),
      })).status).toBe(200)
      expect(deleteDraft).toHaveBeenCalledTimes(1)
    } finally {
      await server.stop()
      await ctx.cleanup()
    }
  })
})
