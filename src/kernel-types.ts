export interface Contact {
  chatType: number
  peerUid: string
  guildId: string
}

export interface ProfileSimpleInfo {
  uid: string
  uin: string
  nick: string
  remark: string
  avatarUrl: string
  longNick?: string
  topTime?: string
  isBlock?: boolean
  isMsgDisturb?: boolean
  categoryId?: number
  /** QQNT 6.9.99 起将全局资料字段移至 coreInfo 下。 */
  coreInfo?: {
    nick?: string
    avatarUrl?: string
    longNick?: string
  }
  baseInfo?: {
    longNick?: string
  }
}

export interface ProfileCoreAndBaseInfo {
  uid?: string
  uin?: string
  coreInfo?: {
    nick?: string
    avatarUrl?: string
  }
  baseInfo?: {
    longNick?: string
  }
}

export interface RecentContactInfo {
  id?: string
  contactId?: string
  sortField?: string
  chatType: number
  peerUid: string
  peerUin: string
  peerName: string
  remark: string
  avatarUrl: string
  unreadCnt: string
  msgId: string
  msgSeq?: string
  msgTime?: string
  senderUid?: string
  senderUin?: string
  topFlag?: number
  topFlagTime?: string
  draftFlag?: number
  draftTime?: string
  atType?: number
  draft?: Array<{
    elementType: number
    content?: string
    custom_content?: string
  }>
  isMsgDisturb?: boolean
  isBlock?: boolean
  unreadFlag?: string | number
  nestedChangedList?: RecentContactInfo[]
  listOfSpecificEventTypeInfosInMsgBox?: Array<{
    eventTypeInMsgBox: number
    msgInfos: Array<{ msgSeq: string, msgTime: string }>
  }>
  abstractContent?: Array<{
    elementType: number
    content?: string
    custom_content?: string
    fileName?: string
  }>
}

export interface MemberInfo {
  uid: string
  uin: string
  nick: string
  remark: string
  cardName: string
  role: number
  avatarPath: string
  isRobot?: boolean
}

export interface KickMemberResponse {
  errCode: number
  errMsg: string
  resultList: Array<{ uid: string, result: number }>
}

/**
 * 群消息通知设置。`getGroupMsgMask()` 结果通过 `onGroupsMsgMaskResult` 异步下发。
 * 原生群助手容器为 chatType 7（KCHATTYPEGROUPHELPER），勿与 ServiceAssistant (118/201) 混淆。
 */
export enum GroupMsgMask {
  UNSPECIFIED = 0,
  /** 接收并提醒 */
  NOTIFY = 1,
  /** 收进群助手且不提醒 */
  ASSISTANT = 2,
  /** 屏蔽群消息 */
  SHIELD = 3,
  /** 接收但不提醒 */
  RECEIVE = 4,
}

export interface GroupMsgMaskInfo {
  groupCode: string
  msgMask: number
}

export interface GroupProfileInfo {
  groupCode: string
  groupName: string
  remarkName?: string
  memberCount?: number
  memberNum?: number
  memberRole?: number
  cmdUinPrivilege?: number
  cmdUinMsgMask?: number
  isTop?: boolean
  toppedTimestamp?: string
}

export interface MsgElement {
  elementType: number
  elementId: string
  textElement?: {
    content: string
    atType?: number
    atUid?: string
    atTinyId?: string
    atNtUid?: string
  }
  faceElement?: {
    faceIndex: number
    faceText?: string
    faceType: number
    packId?: string
    stickerId?: string
    sourceType?: number
    stickerType?: number
    resultId?: string
    imageType?: number
    pokeType?: number
    spokeSummary?: string
    vaspokeName?: string
  }
  replyElement?: {
    replayMsgId: string
    replayMsgSeq?: string
    replayMsgRootSeq?: string
    replayMsgRootMsgId?: string
    sourceMsgIdInRecords?: string
    replyMsgClientSeq?: string
    replyMsgTime?: string
    sourceMsgText?: string
    sourceMsgTextElems: unknown[]
    replyMsgRevokeType: number
    sourceMsgIsIncPic: boolean
    sourceMsgExpired: boolean
  }
  multiForwardMsgElement?: {
    xmlContent?: string
    resId?: string
    fileName?: string
  }
  grayTipElement?: {
    subElementType?: number
    revokeElement?: {
      operatorUid: string
      origMsgSenderUid: string
      isSelfOperate: boolean
      wording: string
    }
    jsonGrayTipElement?: { busiId?: string, recentAbstract: string, jsonStr: string }
    xmlElement?: { busiId?: string, content: string, templId?: string, members?: Map<string, string> }
    fileReceiptElement?: { fileName: string }
    feedMsgElement?: { content: string }
    proclamationElement?: { isSetProclamation: number }
    essenceElement?: { isSetEssence: number }
    buddyElement?: { type: number, elem?: { friendNick: string } }
    groupElement?: {
      type: number
      role: number
      groupName: string
      memberUid: string
      memberNick: string
      memberRemark: string
      adminUid: string
      adminNick: string
      adminRemark: string
      createGroup?: { memberInfo: Array<{ uid: string, name: string }> }
      memberAdd?: {
        showType: number
        otherAdd?: { uid: string, name: string }
        otherAddByOtherQRCode?: {
          inviter: { uid: string, name: string }
          invited: { uid: string, name: string }
        }
        otherAddByYourQRCode?: { uid: string, name: string }
        youAddByOtherQRCode?: { uid: string, name: string }
        otherInviteOther?: {
          inviter: { uid: string, name: string }
          invited: { uid: string, name: string }
        }
        otherInviteYou?: { uid: string, name: string }
        youInviteOther?: { uid: string, name: string }
      }
      shutUp?: {
        duration: string
        admin: { uid: string, card: string, name: string, role: number }
        member: { uid: string, card: string, name: string, role: number }
      }
    }
  }
  pttElement?: {
    duration: number | string
    fileName?: string
    filePath?: string
    fileSize?: number | string
    fileUuid?: string
    fileSubId?: string
    formatType?: number | string
    md5HexStr?: string
    text?: string
    translateStatus?: number
    voiceType?: number
    voiceChangeType?: number
    canConvert2Text?: boolean
    waveAmplitudes?: number[]
    playState?: number
    autoConvertText?: number
    storeID?: number
    otherBusinessInfo?: { aiVoiceType: number }
  }
  videoElement?: {
    filePath?: string
    fileName: string
    videoMd5?: string
    thumbMd5?: string
    /** 时长（秒）。 */
    fileTime: number
    fileWidth?: number
    fileHeight?: number
    thumbSize?: number
    /** 1 avi, 2 mp4, 3 wmv, 4 mkv, 5 rmvb, 6 rm, 7 asf, 8 mov, 9 mod, 10 ts, 11 mts */
    fileFormat?: number
    fileSize?: string
    thumbWidth?: number
    thumbHeight?: number
    thumbPath?: Map<number, string>
    fileUuid?: string
    fileSubId?: string
    fileBizId?: number
    originVideoMd5?: string
    /** 0 H.264，1 H.265。 */
    sourceVideoCodecFormat?: number
  }
  arkElement?: { bytesData: string }
  markdownElement?: { content: string }
  structLongMsgElement?: { xmlContent?: string, resId?: string }
  structMsgElement?: { xmlContent?: string }
  giphyElement?: { id: string }
  walletElement?: { name: string }
  liveGiftElement?: { kStrGiftName: string, kUInt64GiftNum: string }
  textGiftElement?: { giftName: string }
  calendarElement?: { summary: string, msg: string }
  avRecordElement?: {
    type?: number
    time?: string
    text?: string
    mainType?: number
    hasRead?: boolean
    extraType?: number
  }
  faceBubbleElement?: { content?: string, faceSummary?: string, oldVersionStr?: string }
  shareLocationElement?: { text?: string }
  tofuRecordElement?: {
    descriptionContent?: { title?: string }
    contentlist?: Array<{ title?: string }>
  }
  inlineKeyboardElement?: {
    botAppid: string
    rows: Array<{ buttons: Array<{
      id: string
      label: string
      visitedLabel: string
      style: number
      type: number
      clickLimit: number
      unsupportTips: string
      data: string
      atBotShowChannelList: boolean
      permissionType: number
      specifyRoleIds: string[]
      specifyTinyids: string[]
    }> }>
  }
  picElement?: {
    fileName: string
    fileSize: string
    picWidth: number
    picHeight: number
    md5HexStr: string
    sourcePath?: string
    fileUuid: string
    fileSubId: string
    originImageMd5?: string
    thumbFileSize?: number
    original?: boolean
    fileBizId?: number
    originImageUrl?: string
    thumbPath?: Map<number, string>
    picSubType?: number
    picType?: number
  }
  marketFaceElement?: MarketFaceElement
  fileElement?: {
    fileMd5: string
    fileName: string
    filePath: string
    fileSize: string
    file10MMd5: string
    fileSha: string
    fileSha3: string
    fileUuid: string
    fileSubId: string
    fileBizId?: number
  }
}

export interface MarketFaceElement {
  itemType: number
  faceInfo: number
  emojiPackageId: number
  subType: number
  mediaType: number
  imageWidth: number
  imageHeight: number
  faceName?: string
  emojiId?: string
  key?: string
  emojiType?: number
  staticFacePath?: string
  dynamicFacePath?: string
}

export interface CustomEmotionData {
  emoPath: string
  isExist: boolean
  resId: string
  url: string
  md5: string
  emoOriginalPath: string
  thumbPath: string
  isAPNG: boolean
  isMarkFace: boolean
  eId: string
  epId: string
  desc: string
}

export interface MarketStickerPackInfo {
  epId: number
  wordingId: number
  tabType: number
  tabName: string
}

export interface BottomEmojiTabInfo {
  epId: number
  wordingId: number
  bottomEmojitabType: number
  tabName: string
  isHide: boolean
}

export interface MsgRecord {
  msgId: string
  msgSeq?: string
  msgType?: number
  subMsgType?: number
  chatType: number
  sendType: number
  senderUid: string
  senderUin: string
  peerUid: string
  peerUin: string
  peerName: string
  msgTime: string
  sendStatus: number
  sendRemarkName: string
  sendMemberName: string
  sendNickName: string
  /** 导入或转发消息保留的发送者头像标识。 */
  avatarMeta?: string
  avatarFlag?: number
  /** 合并转发子消息的原始元信息（子消息自身 sender 为共享占位账号，需从此字段取真实头像）。 */
  multiTransInfo?: {
    status?: number
    msgId?: number | string
    friendFlag?: number
    fromAnonId?: string
    fromFaceUrl?: string
  }
  elements: MsgElement[]
  records?: MsgRecord[]
  emojiLikesList?: Array<{
    emojiId: string
    emojiType: string
    likesCnt: string
    isClicked: boolean
  }>
}

export interface EmojiLikesUserInfo {
  tinyId: string
  nickName: string
  headUrl: string
}

export interface ContactMsgBoxInfo {
  contact: Contact
  firstUnreadMsgInfo?: {
    msgSeq: string
    msgTime: string
  }
  unreadCnt?: string
  listOfSpecificEventTypeInfosInMsgBox?: Array<{
    eventTypeInMsgBox: number
    msgInfos: Array<{ msgSeq: string, msgTime: string }>
  }>
}

export interface NativeUnreadCountEntry {
  peer: Contact
  show_unread_cnt?: { type?: number, cnt?: number }
  atme_unread_cnt?: { type?: number, cnt?: number }
  atall_unread_cnt?: { type?: number, cnt?: number }
  related_to_me_cnt?: number
  last_related_to_me_type?: number
}

export interface NativeFriendGroup {
  categoryId?: number
  categroyName?: string
  categoryName?: string
  buddyList: ProfileSimpleInfo[]
}

export interface FileTransNotifyInfo {
  fileModelId: string
  msgElementId: string
  msgId: string
  fileErrCode: string
  fileErrMsg: string
  fileSrvErrCode?: string
  clientMsg?: string
  step?: number
  fileDownType: number
  thumbSize: number
  filePath: string
  totalSize: string
  trasferStatus: number
}

export interface GroupFileListParams {
  sortType: number
  fileCount: number
  startIndex: number
  sortOrder: number
  showOnlinedocFolder: number
  folderId?: string
}

export interface GroupFileListItem {
  peerId: string
  type: number
  folderInfo?: {
    folderId: string
    parentFolderId: string
    folderName: string
    createTime: number
    modifyTime: number
    createUin: string
    creatorName: string
    totalFileCount: number
    modifyUin: string
    modifyName: string
    usedSpace: string
  }
  fileInfo?: {
    fileModelId: string
    fileId: string
    fileName: string
    fileSize: string
    busId: number
    uploadedSize: string
    uploadTime: number
    deadTime: number
    modifyTime: number
    downloadTimes: number
    sha: string
    sha3: string
    md5: string
    uploaderLocalPath: string
    uploaderName: string
    uploaderUin: string
    parentFolderId: string
    localPath: string
    transStatus: number
    transType: number
    elementId: string
    isFolder: boolean
  }
}

export interface GroupFileListResult {
  retCode: number
  retMsg: string
  clientWording: string
  isEnd: boolean
  item: GroupFileListItem[]
  allFileCount: number
  nextIndex: number
  reqId: number
}

export interface KernelMsgService {
  sendSsoCmdReqByContend?(
    command: string,
    payload: Uint8Array,
  ): Promise<Buffer | Uint8Array | {
    result?: number
    errMsg?: string
    rspbuffer?: Buffer | Uint8Array
  }>
  addKernelMsgListener(listener: unknown): string
  removeKernelMsgListener(listenerId: string): void
  sendMsg(msgId: string, peer: Contact, msgElements: MsgElement[], attrs: Map<number, unknown>): Promise<{ result: number, errMsg: string }>
  getRichMediaFilePathForGuild?(file: {
    md5HexStr: string
    fileName: string
    elementType: number
    elementSubType: number
    thumbSize: number
    needCreate: boolean
    downloadType: number
    file_uuid: string
  }): string
  downloadRichMedia?(request: {
    msgId: string
    peerUid: string
    chatType: number
    elementId: string
    downloadType: number
    thumbSize: number
    filePath: string
    fileModelId: string
    downSourceType: number
    triggerType: number
  }): unknown
  recallMsg(peer: Contact, msgIds: string[]): Promise<{ result: number, errMsg: string }>
  setSpecificMsgReadAndReport?(peer: Contact, msgId: string): Promise<{ result: number, errMsg: string }>
  setMsgRead?(peer: Contact): Promise<{ result: number, errMsg: string }>
  setMarkUnreadFlag?(peer: Contact, marked: boolean): Promise<{ result: number, errMsg: string }> | void
  setDraft?(peer: Contact, msgElements: MsgElement[]): Promise<{ result: number, errMsg: string }>
  getDraft?(peer: Contact): Promise<{ result: number, errMsg: string, msgElements?: MsgElement[], draftTime?: string }>
  deleteDraft?(peer: Contact): Promise<{ result: number, errMsg: string }>
  getFirstUnreadAtMsg?(peer: Contact): Promise<{ result: number, errMsg: string, atInfoList?: Array<{ atType: number, msgSeq: string }> }>
  getUnreadCntInfo?(peers: Contact[]): Promise<{ result: number, errMsg: string, unreadCntInfos?: NativeUnreadCountEntry[] }>
  deleteMsg(peer: Contact, msgIds: string[]): Promise<{ result: number, errMsg: string }>
  forwardMsg(msgIds: string[], source: Contact, destinations: Contact[], attrs: Map<number, unknown>): Promise<{ result: number, errMsg: string }>
  multiForwardMsg?(
    messages: Array<{ msgId: string, senderShowName?: string }>,
    source: Contact,
    destination: Contact,
  ): Promise<{ result: number, errMsg: string }>
  multiForwardMsgWithComment?(
    messages: Array<{ msgId: string, senderShowName?: string }>,
    source: Contact,
    destination: Contact,
    commentElements: MsgElement[],
    attrs: Map<number, unknown>,
  ): Promise<{ result: number, errMsg: string }>
  getMultiMsg?(
    peer: Contact,
    rootMsgId: string,
    parentMsgId: string,
  ): Promise<{ result: number, errMsg: string, msgList: MsgRecord[] }>
  getMsgs(peer: Contact, msgId: string, count: number, queryOrder: boolean): Promise<{ result: number, errMsg: string, msgList: MsgRecord[] }>
  getMsgsIncludeSelf?(peer: Contact, msgId: string, count: number, queryOrder: boolean): Promise<{ result: number, errMsg: string, msgList: MsgRecord[] }>
  getAioFirstViewLatestMsgs?(peer: Contact, count: number): Promise<{
    result: number
    errMsg: string
    msgList: MsgRecord[]
    needContinueGetMsg: boolean
  }>
  getMsgsBySeqAndCount?(
    peer: Contact, msgSeq: string, count: number, queryOrder: boolean, includeDeleteMsg: boolean,
  ): Promise<{ result: number, errMsg: string, msgList: MsgRecord[] }>
  getMsgsByMsgId(peer: Contact, msgIds: string[]): Promise<{ result: number, errMsg: string, msgList: MsgRecord[] }>
  translatePtt2Text?(
    msgId: string,
    peer: Contact,
    msgElement: MsgElement,
  ): Promise<{ result: number, errMsg: string }>
  getSourceOfReplyMsg?(
    peer: Contact, msgId: string, sourceMsgSeq: string,
  ): Promise<{ result: number, errMsg: string, msgList: MsgRecord[] }>
  getSourceOfReplyMsgByClientSeqAndTime?(
    peer: Contact, msgId: string, msgClientSeq: string, msgTime: string,
  ): Promise<{ result: number, errMsg: string, msgList: MsgRecord[] }>
  generateMsgUniqueId?(chatType: number, time: string): string
  getMsgUniqueId?(time: string): string
  getLatestDbMsgs?(peer: Contact, count: number): Promise<{ result: number, errMsg: string, msgList: MsgRecord[] }>
  getFirstUnreadMsgSeq?(peer: Contact): Promise<{ result: number, errMsg: string, seq: string }>
  getABatchOfContactMsgBoxInfo?(contacts: Contact[]): Promise<{
    result: number
    errMsg: string
    contactMsgBoxInfos: ContactMsgBoxInfo[]
  }>
  getEmojiResourcePath?(type: number): Promise<{ result: number, errMsg: string, resourcePath: string }>
  getRichMediaFilePath?(
    elementType: number, elementSubType: number, md5HexStr: string, fileName: string,
    fileType: number, thumbSize: number, needCreate: boolean,
  ): string
  getRichMediaFilePathForMobileQQSend?(pathInfo: {
    elementType: number
    elementSubType: number
    md5HexStr: string
    fileName: string
    downloadType: number
    thumbSize: number
    file_uuid: string
    needCreate: boolean
  }): string
  setMsgEmojiLikes?(
    peer: Contact,
    msgSeq: string,
    emojiId: string,
    emojiType: string,
    setEmoji: boolean,
  ): Promise<{ result: number, errMsg: string }>
  clickInlineKeyboardButton?(info: {
    guildId: string
    peerId: string
    botAppid: string
    msgSeq: string
    buttonId: string
    callback_data: string
    dmFlag: number
    chatType: number
  }): Promise<{
    result: number
    errMsg: string
    status: number
    promptText: string
    promptType: number
    promptIcon: number
  }>
  getMsgEmojiLikesList?(
    peer: Contact,
    msgSeq: string,
    emojiId: string,
    emojiType: string,
    cookie: string,
    bForward: boolean,
    number: number,
  ): Promise<{
    result: number
    errMsg: string
    emojiLikesList: EmojiLikesUserInfo[]
    cookie: string
    isLastPage: boolean
    isFirstPage: boolean
  }>
  fetchFavEmojiList?(
    resId: string, count: number, backwardFetch: boolean, forceRefresh: boolean,
  ): Promise<{ result: number, errMsg: string, emojiInfoList: CustomEmotionData[] }>
  addFavEmoji?(request: {
    emojiId: string
    packageId: number
    emojiPath: string
    fileSize: string
    fileName: string
    md5: string
    isMarkFace: boolean
    isOrigin: boolean
  }): Promise<{ result: number, errMsg: string, isExist: number }>
  deleteFavEmoji?(resIds: string[]): Promise<{ result: number, errMsg: string }>
  fetchMarketEmoticonList?(timeStamp: number, segmentFlag: number): Promise<{
    result: number
    errMsg: string
    marketEmoticonInfo: {
      roamEmojiTab: {
        timesTamp: number
        segmentFlag: number
        ordinaryTabinfoList: MarketStickerPackInfo[]
        magicTabinfoList: MarketStickerPackInfo[]
        smallTabinfoList: MarketStickerPackInfo[]
        epIds: number[]
      }
    }
  }>
  fetchBottomEmojiTableList?(request: {
    commonReqInfo: { appVersion: string, businessId: number }
    timeStamp: number
    segmentFlag: number
  }): Promise<{
    result: number
    errMsg: string
    marketEmoticonInfo: {
      /** QQ 9.9.33 可能将已安装的商城表情包放在旧版 roamEmojiTab 中，而 emojiNewTabs 为空。 */
      roamEmojiTab?: {
        timesTamp: number
        segmentFlag: number
        ordinaryTabinfoList: MarketStickerPackInfo[]
        magicTabinfoList: MarketStickerPackInfo[]
        smallTabinfoList: MarketStickerPackInfo[]
        epIds: number[]
      }
      segmentFlag: number
      emojiNewTabs: BottomEmojiTabInfo[]
    }
  }>
  fetchMarketEmoticonShowImage?(request: {
    epId: number
    wordingId: string
    type: number
    name: string
    valid: boolean
  }): Promise<{ result: number, errMsg: string }>
  fetchMarketEmotionJsonFile?(epId: number): Promise<{ result: number, errMsg: string }>
  fetchMarketEmoticonAioImage?(request: {
    epId: number
    eId: string
    name: string
    encryptKey: string
    width: number
    height: number
    jobType: number
  }): Promise<{ result: number, errMsg: string }>
  fetchMarketEmoticonAuthDetail?(request: {
    epId: number
    eId: string
    /** 0 添加收藏，1 单条转发鉴权。 */
    scene: number
  }): Promise<{ result: number, errMsg: string }>
  getMarketEmoticonPath?(
    epId: number, eIds: string[], serviceType: number,
  ): Map<string, { isExist: boolean, path: string }> | Promise<{
    result: number
    errMsg: string
    pathMap: Map<string, { isExist: boolean, path: string }>
  }>
  getMarketEmoticonEncryptKeys?(
    epId: number, eIds: string[],
  ): Promise<{ result: number, errMsg: string, encryptKeyMap: Map<string, string> }>
  getFavMarketEmoticonInfo?(
    epId: number, eId: string,
  ): Promise<{ result: number, errMsg: string, favMarketEmoticonInfo: {
    eId: string
    width: number
    height: number
    faceName: string
  } }>
}

export interface KernelRecentService {
  addKernelRecentContactListener?(listener: unknown): string
  removeKernelRecentContactListener?(listenerId: string): void
  getRecentContactList?(): Promise<{ result: number, errMsg: string }>
  getRecentContactListSync?(): {
    errCode: number
    errMsg: string
    sortedContactList: string[]
    changedList: RecentContactInfo[]
  }
  getRecentContactListSyncLimit?(count: number): {
    errCode: number
    errMsg: string
    sortedContactList: string[]
    changedList: RecentContactInfo[]
  }
  getRecentContactInfos(): Promise<{ result: number, errMsg: string, relation: RecentContactInfo[] }>
  setContactListTop?(isTop: boolean, items: Array<{ chatType: number, uin: string, uid: string, groupCode: string }>): Promise<{ result: number, errMsg: string }>
}

export interface BuddyRequest {
  friendUid?: string
  reqTime?: string | number
  isInitiator?: boolean
  isDecide?: boolean
  reqType?: number
  extWords?: string
  isUnread?: boolean
  isDoubt?: boolean
  friendNick?: string
  sourceId?: string
  groupCode?: string
  isBuddy?: boolean
  isAgreed?: boolean
  relation?: number
}

export interface DoubtBuddyRequest {
  uid?: string
  nick?: string
  source?: string
  reason?: string
  msg?: string
  groupCode?: string
  reqTime?: string | number
}

export interface DoubtBuddyReqChange {
  reqId?: string
  cookie?: string
  doubtList?: DoubtBuddyRequest[]
}

export interface KernelBuddyService {
  addKernelBuddyListener(listener: unknown): string
  removeKernelBuddyListener(listenerId: string): void
  getBuddyList(force: boolean): Promise<{ result: number, errMsg: string }>
  /** 列表数据可能通过 `onBuddyReqChange` 回调下发，而非直接返回。 */
  getBuddyReq?(): Promise<unknown>
  getDoubtBuddyReq?(reqId: string, count: number, cookie: string): Promise<unknown>
  approvalFriendRequest?(request: {
    friendUid: string
    reqTime: string | number
    accept: boolean
  }): Promise<unknown>
  getBuddyNick?(uids: string[]): Map<string, string>
  getBuddyRemark?(uids: string[]): Map<string, string>
  getAvatarUrl?(uids: string[], sizeType: number): Map<string, string>
  setBlock?(uid: number, isBlock: boolean): unknown
  isBlocked?(uid: string): boolean
  setMsgNotify?(uid: string, noDisturb: boolean): Promise<{ result: number, errMsg: string }>
  setTop?(uid: string, isTop: boolean): Promise<{ result: number, errMsg: string }>
  setBatchBuddyCategory?(uids: string[], categoryId: number): Promise<{ result: number, errMsg: string }>
  addCategory?(name: string): Promise<{ result: number, errMsg: string }>
  delCategory?(categoryId: number): Promise<{ result: number, errMsg: string }>
  renameCategory?(categoryId: number, name: string): Promise<{ result: number, errMsg: string }>
  resortCategory?(items: Array<{ categoryId: number, categroyName: string }>): Promise<{ result: number, errMsg: string }>
}

export interface KernelProfileService {
  addKernelProfileListener(listener: unknown): string
  removeKernelProfileListener(listenerId: string): void
  getUserSimpleInfo(force: boolean, uids: string[]): Promise<{ result: number, errMsg: string }>
  getCoreAndBaseInfo?(callFrom: string, uids: string[]): Promise<Map<string, ProfileCoreAndBaseInfo>>
  /** source：0=KDB 缓存、1=KSERVER 强拉；bizList [0]=KALL。结果经 onUserDetailInfoChanged 回调下发。 */
  fetchUserDetailInfo?(callFrom: string, uids: string[], source: number, bizList: number[]): Promise<{ result: number, errMsg: string }>
}

/** fetchUserDetailInfo 的结果载荷（NodeIKernelProfileListener/onUserDetailInfoChanged）。 */
export interface UserProfileDetail {
  uid?: string
  uin?: string
  commonExt?: { qqLevel?: number }
}

export interface GroupNotify {
  seq?: string | number
  type?: number
  status?: number
  group?: { groupCode?: string, groupName?: string }
  user1?: { uid?: string, nickName?: string }
  user2?: { uid?: string, nickName?: string }
  actionUser?: { uid?: string, nickName?: string }
  actionTime?: string | number
  postscript?: string
  invitationExt?: string
}

export interface KernelGroupService {
  addKernelGroupListener(listener: unknown): string
  removeKernelGroupListener(listenerId: string): void
  getGroupList(force: boolean): Promise<{ result: number, errMsg: string }>
  /** 通知数据可能通过群 listener 回调下发，而非直接返回。 */
  getSingleScreenNotifies?(doubt: boolean, startSeq: string, count: number): Promise<unknown>
  operateSysNotify?(doubt: boolean, request: {
    operateType: 1 | 2
    targetMsg: { seq: string | number, type: number, groupCode: string, postscript: string }
  }): Promise<unknown>
  getGroupDetailInfo?(groupCode: string, source: number): Promise<{ result: number, errMsg: string }>
  getGroupMsgMask?(): Promise<{ result: number, errMsg: string }>
  setGroupMsgMask?(groupCode: string, mask: GroupMsgMask): Promise<{ result: number, errMsg: string }>
  setTop?(groupCode: string, isTop: boolean): Promise<{ result: number, errMsg: string }>
  /** 设置或取消群管理员（2 普通成员，3 管理员）。 */
  modifyMemberRole?(groupCode: string, uid: string, role: 2 | 3): Promise<{ result: number, errMsg: string }>
  /** 踢出群成员。原生绑定强制校验 4 个参数，`reason` 不可省略。 */
  kickMember?(groupCode: string, uids: string[], refuseForever: boolean, reason: string): Promise<KickMemberResponse>
  setMemberShutUp?(groupCode: string, members: Array<{ uid: string, timeStamp: number }>): Promise<{ result: number, errMsg: string }>
  createMemberListScene(groupCode: string, scene: string): string
  destroyMemberListScene(sceneId: string): void
  getNextMemberList(sceneId: string, lastId: { uid: string, index: number }, count: number): Promise<{
    errCode: number
    errMsg: string
    result: { ids: Array<{ uid: string, index: number }>, infos: Map<string, MemberInfo>, finish: boolean, hasRobot?: boolean }
  }>
  /** 结果通过 `onMemberInfoChange` 回调下发。 */
  getMemberInfo?(groupCode: string, uids: string[], forceFetch: boolean): Promise<{ result: number, errMsg: string }>
  /** 群公告：结果通过 `onGroupBulletinChange` 回调下发。 */
  getGroupBulletin?(groupCode: string): Promise<{ result: number, errMsg: string }>
  /** 删除群公告，`psKey` 取自 qun.qq.com 的 pskey。 */
  deleteGroupBulletin?(groupCode: string, psKey: string, feedsId: string): Promise<{ result: number, errMsg: string }>
  /** 发布群公告，`pinned` 为 1 表示置顶。 */
  publishGroupBulletin?(groupCode: string, psKey: string, request: {
    text: string
    pinned: number
    oldFeedsId?: string
  }): Promise<{ result: number, errMsg: string }>
  /** 修改群资料（含加群方式 / 入群问题），`filter` 决定哪些字段生效。 */
  modifyGroupDetailInfoV2?(request: unknown, operationType: number): Promise<{ result: number, errMsg: string }>
}

export interface KernelRichMediaService {
  getRichMediaFileDir?(elementType: number, downType: number, isTemp: boolean): string
  getGroupFileList?(groupCode: string, params: GroupFileListParams): number
}

export interface KernelAVSDKService {
  addKernelAVSDKListener(listener: unknown): string
  removeKernelAVSDKListener(listenerId: string): void
  setActionFromAVSDK(action: number, bytes: Uint8Array): unknown
}

export interface KernelBaseEmojiService {
  fetchFullSysEmojis?(request: {
    fetchAdvaceSource: boolean
    fetchBaseSource: boolean
    pullMoment: number
    pullType: number
    refresh: boolean
    thresholdValue: number
  }): Promise<{
    result: number
    errMsg: string
    rsp?: unknown
  }>
}

export interface KernelRobotService {
  /** 获取 QQ 机器人账号的 UIN 号段（元素结构形如 `{ minUin, maxUin }`）。 */
  getRobotUinRange?(request: {
    justFetchMsgConfig: string
    type: number
    version: number
    aioKeywordVersion: number
  }): Promise<{ response?: { robotUinRanges?: unknown[] } } & Record<string, unknown>>
}

export interface KernelSession {
  getMsgService(): KernelMsgService
  getRecentContactService(): KernelRecentService
  getBuddyService(): KernelBuddyService
  getProfileService?(): KernelProfileService
  getGroupService(): KernelGroupService
  getAVSDKService?(): KernelAVSDKService
  getRobotService?(): KernelRobotService
  getBaseEmojiService?(): KernelBaseEmojiService
  getRichMediaService(): KernelRichMediaService
  getSettingService?(): KernelSettingService
  getAvatarService?(): {
    getAvatarPath(uid: string, size: number): string
    forceDownloadAvatar(uid: string, size: number): Promise<{ result: number, errMsg: string }>
    getGroupAvatarPath(groupCode: string, size: number): string
    getConfGroupAvatarPath(groupCode: string): string
    forceDownloadGroupAvatar(groupCode: string, size: number): Promise<{ result: number, errMsg: string }>
  }
  getUixConvertService(): {
    getUid(uins: Set<string>): Promise<{ uidInfo: Map<string, string> }>
    getUin(uids: Set<string>): Promise<{ uinInfo: Map<string, string> }>
  }
}

export interface KernelSettingService {
  getAutoLoginSwitch?(): Promise<{ result: number, errMsg: string, state: boolean }>
  setAutoLoginSwitch(state: boolean): Promise<{ result: number, errMsg: string }>
}

export interface QRCodeInfo {
  pngBase64QrcodeData: string
  qrcodeUrl: string
  expireTime: number
  pollTimeInterval: number
}

export interface QRCodeLoginResult {
  account: string
  mainAccount: string
  uin: string
  uid: string
  nickName: string
  gender: number
  age: number
  faceUrl: string
}

export interface KernelLoginListener {
  onLoginConnected?(): void
  onLoginDisConnected?(): void
  onLoginConnecting?(): void
  onQRCodeGetPicture?(info: QRCodeInfo): void
  onQRCodeLoginPollingStarted?(expireTime: number, pollTimeInterval: number): void
  onQRCodeSessionUserScaned?(code: number, avatarUrl: string): void
  onLoginState?(state: number): void
  onQRCodeLoginSucceed?(result: QRCodeLoginResult): void
  onQRCodeSessionFailed?(errorType: number, errorCode: number, errorMessage: string): void
  onLoginFailed?(errorType: number, info: { title: string, message: string }): void
  onUserLoggedIn?(uin: string): void
  onQRCodeSessionQuickLoginFailed?(code: number, errorMessage: string, result: QRCodeInfo): void
}

export interface KernelLoginService {
  get?(): KernelLoginService
  addKernelLoginListener(listener: KernelLoginListener): void
  removeKernelLoginListener?(listener: KernelLoginListener): void
  getQRCodePicture(): boolean
  startPolling(): boolean
  abortPolling?(): boolean
}

export interface KernelModule {
  NodeIQQNTWrapperSession: { prototype: { init(config: InitSessionConfig, ...args: unknown[]): unknown } }
  NodeIKernelMsgListener?: new (handlers: Record<string, (...args: never[]) => unknown>) => unknown
  NodeIKernelBuddyListener?: new (handlers: Record<string, (...args: never[]) => unknown>) => unknown
  NodeIKernelProfileListener?: new (handlers: Record<string, (...args: never[]) => unknown>) => unknown
  NodeIKernelGroupListener?: new (handlers: Record<string, (...args: never[]) => unknown>) => unknown
  NodeIKernelRecentContactListener?: new (handlers: Record<string, (...args: never[]) => unknown>) => unknown
  NodeIKernelSearchListener?: new (handlers: Record<string, (...args: never[]) => unknown>) => unknown
  NodeIKernelLoginService?: (new (...args: unknown[]) => KernelLoginService) & {
    get?(): KernelLoginService
    create?(): KernelLoginService
  }
  NodeIKernelLoginListener?: new (handlers: KernelLoginListener) => KernelLoginListener
  NodeIAVSDKListener?: new (handlers: Record<string, (...args: never[]) => unknown>) => unknown
}

export interface InitSessionConfig {
  selfUin: string
  selfUid: string
  // 部分 Linux QQ 构建在运行时不提供 userPath，不能假定该字段一定存在。
  userPath?: string
}
