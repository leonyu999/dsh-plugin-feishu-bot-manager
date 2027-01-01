/**
 * 飞书 Bot 管理 — Client 半部（浏览器动态模块）
 *
 * 注册内容：
 * 1. sidebar.panellist —— 左侧栏面板图标（点击切换到本插件的主面板）。
 * 2. main —— 以相同 id 为 key 的主面板内容：飞书 Bot 配置管理页面。
 *
 * 数据来源：Host 半部注册的 /feishu-bot/api 路由（同源 fetch，自动携带已认证会话）。
 * 清单（模型 / 工具 / 工作区）全部来自运行中的 DSH 实时数据。
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-feishu-bot-manager',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo, useRef } = React;

    const NS = 'feishu-bot-manager';
    const PANEL_ID = 'feishu-bot-manager';
    const API = '/feishu-bot/api';
    const STATUS_POLL_MS = 5000;
    const DEFAULT_OUTPUT_FILE_TYPES = 'png, jpg, jpeg, gif, webp, mp4, mov, m4v, webm, html, htm, md, markdown, csv';
    const DEFAULT_TTS_VOICE = 'Robot_Armor';
    /** 新 Bot 的默认模型与默认推理级别。 */
    const DEFAULT_BOT_MODEL = 'minimax-cn/DeepSeek-Flash';
    const DEFAULT_REASONING_EFFORT = 'max';

    // MiniMax 官方系统音色快照（与企微 Bot 管理页共用同一份清单），用于 TTS 音色下拉选择。
    // feishu-system-voices:begin
    const MINIMAX_VOICES = [
      {"voiceId":"English_expressive_narrator","language":"English","name":"Expressive Narrator"},
      {"voiceId":"English_radiant_girl","language":"English","name":"Radiant Girl"},
      {"voiceId":"English_magnetic_voiced_man","language":"English","name":"Magnetic-voiced Male"},
      {"voiceId":"English_compelling_lady1","language":"English","name":"Compelling Lady"},
      {"voiceId":"English_Aussie_Bloke","language":"English","name":"Aussie Bloke"},
      {"voiceId":"English_captivating_female1","language":"English","name":"Captivating Female"},
      {"voiceId":"English_Upbeat_Woman","language":"English","name":"Upbeat Woman"},
      {"voiceId":"English_Trustworth_Man","language":"English","name":"Trustworthy Man"},
      {"voiceId":"English_CalmWoman","language":"English","name":"Calm Woman"},
      {"voiceId":"English_UpsetGirl","language":"English","name":"Upset Girl"},
      {"voiceId":"English_Gentle-voiced_man","language":"English","name":"Gentle-voiced Man"},
      {"voiceId":"English_Whispering_girl","language":"English","name":"Whispering girl"},
      {"voiceId":"English_Diligent_Man","language":"English","name":"Diligent Man"},
      {"voiceId":"English_Graceful_Lady","language":"English","name":"Graceful Lady"},
      {"voiceId":"English_ReservedYoungMan","language":"English","name":"Reserved Young Man"},
      {"voiceId":"English_PlayfulGirl","language":"English","name":"Playful Girl"},
      {"voiceId":"English_ManWithDeepVoice","language":"English","name":"Man With Deep Voice"},
      {"voiceId":"English_MaturePartner","language":"English","name":"Mature Partner"},
      {"voiceId":"English_FriendlyPerson","language":"English","name":"Friendly Guy"},
      {"voiceId":"English_MatureBoss","language":"English","name":"Bossy Lady"},
      {"voiceId":"English_Debator","language":"English","name":"Male Debater"},
      {"voiceId":"English_LovelyGirl","language":"English","name":"Lovely Girl"},
      {"voiceId":"English_Steadymentor","language":"English","name":"Reliable Man"},
      {"voiceId":"English_Deep-VoicedGentleman","language":"English","name":"Deep-voiced Gentleman"},
      {"voiceId":"English_Wiselady","language":"English","name":"Wise Lady"},
      {"voiceId":"English_CaptivatingStoryteller","language":"English","name":"Captivating Storyteller"},
      {"voiceId":"English_DecentYoungMan","language":"English","name":"Decent Young Man"},
      {"voiceId":"English_SentimentalLady","language":"English","name":"Sentimental Lady"},
      {"voiceId":"English_ImposingManner","language":"English","name":"Imposing Queen"},
      {"voiceId":"English_SadTeen","language":"English","name":"Teen Boy"},
      {"voiceId":"English_PassionateWarrior","language":"English","name":"Passionate Warrior"},
      {"voiceId":"English_WiseScholar","language":"English","name":"Wise Scholar"},
      {"voiceId":"English_Soft-spokenGirl","language":"English","name":"Soft-Spoken Girl"},
      {"voiceId":"English_SereneWoman","language":"English","name":"Serene Woman"},
      {"voiceId":"English_ConfidentWoman","language":"English","name":"Confident Woman"},
      {"voiceId":"English_PatientMan","language":"English","name":"Patient Man"},
      {"voiceId":"English_Comedian","language":"English","name":"Comedian"},
      {"voiceId":"English_BossyLeader","language":"English","name":"Bossy Leader"},
      {"voiceId":"English_Strong-WilledBoy","language":"English","name":"Strong-Willed Boy"},
      {"voiceId":"English_StressedLady","language":"English","name":"Stressed Lady"},
      {"voiceId":"English_AssertiveQueen","language":"English","name":"Assertive Queen"},
      {"voiceId":"English_AnimeCharacter","language":"English","name":"Female Narrator"},
      {"voiceId":"English_Jovialman","language":"English","name":"Jovial Man"},
      {"voiceId":"English_WhimsicalGirl","language":"English","name":"Whimsical Girl"},
      {"voiceId":"English_Kind-heartedGirl","language":"English","name":"Kind-Hearted Girl"},
      {"voiceId":"Chinese (Mandarin)_Reliable_Executive","language":"Chinese (Mandarin)","name":"Reliable Executive"},
      {"voiceId":"Chinese (Mandarin)_News_Anchor","language":"Chinese (Mandarin)","name":"News Anchor"},
      {"voiceId":"Chinese (Mandarin)_Unrestrained_Young_Man","language":"Chinese (Mandarin)","name":"Unrestrained Young Man"},
      {"voiceId":"Chinese (Mandarin)_Mature_Woman","language":"Chinese (Mandarin)","name":"Mature Woman"},
      {"voiceId":"Arrogant_Miss","language":"Chinese (Mandarin)","name":"Arrogant Miss"},
      {"voiceId":"Robot_Armor","language":"Chinese (Mandarin)","name":"Robot Armor"},
      {"voiceId":"Chinese (Mandarin)_Kind-hearted_Antie","language":"Chinese (Mandarin)","name":"Kind-hearted Antie"},
      {"voiceId":"Chinese (Mandarin)_HK_Flight_Attendant","language":"Chinese (Mandarin)","name":"HK Flight Attendant"},
      {"voiceId":"Chinese (Mandarin)_Humorous_Elder","language":"Chinese (Mandarin)","name":"Humorous Elder"},
      {"voiceId":"Chinese (Mandarin)_Gentleman","language":"Chinese (Mandarin)","name":"Gentleman"},
      {"voiceId":"Chinese (Mandarin)_Warm_Bestie","language":"Chinese (Mandarin)","name":"Warm Bestie"},
      {"voiceId":"Chinese (Mandarin)_Stubborn_Friend","language":"Chinese (Mandarin)","name":"Stubborn Friend"},
      {"voiceId":"Chinese (Mandarin)_Sweet_Lady","language":"Chinese (Mandarin)","name":"Sweet Lady"},
      {"voiceId":"Chinese (Mandarin)_Southern_Young_Man","language":"Chinese (Mandarin)","name":"Southern Young Man"},
      {"voiceId":"Chinese (Mandarin)_Wise_Women","language":"Chinese (Mandarin)","name":"Wise Women"},
      {"voiceId":"Chinese (Mandarin)_Gentle_Youth","language":"Chinese (Mandarin)","name":"Gentle Youth"},
      {"voiceId":"Chinese (Mandarin)_Warm_Girl","language":"Chinese (Mandarin)","name":"Warm Girl"},
      {"voiceId":"Chinese (Mandarin)_Male_Announcer","language":"Chinese (Mandarin)","name":"Male Announcer"},
      {"voiceId":"Chinese (Mandarin)_Kind-hearted_Elder","language":"Chinese (Mandarin)","name":"Kind-hearted Elder"},
      {"voiceId":"Chinese (Mandarin)_Cute_Spirit","language":"Chinese (Mandarin)","name":"Cute Spirit"},
      {"voiceId":"Chinese (Mandarin)_Radio_Host","language":"Chinese (Mandarin)","name":"Radio Host"},
      {"voiceId":"Chinese (Mandarin)_Lyrical_Voice","language":"Chinese (Mandarin)","name":"Lyrical Voice"},
      {"voiceId":"Chinese (Mandarin)_Straightforward_Boy","language":"Chinese (Mandarin)","name":"Straightforward Boy"},
      {"voiceId":"Chinese (Mandarin)_Sincere_Adult","language":"Chinese (Mandarin)","name":"Sincere Adult"},
      {"voiceId":"Chinese (Mandarin)_Gentle_Senior","language":"Chinese (Mandarin)","name":"Gentle Senior"},
      {"voiceId":"Chinese (Mandarin)_Crisp_Girl","language":"Chinese (Mandarin)","name":"Crisp Girl"},
      {"voiceId":"Chinese (Mandarin)_Pure-hearted_Boy","language":"Chinese (Mandarin)","name":"Pure-hearted Boy"},
      {"voiceId":"Chinese (Mandarin)_Soft_Girl","language":"Chinese (Mandarin)","name":"Soft Girl"},
      {"voiceId":"Chinese (Mandarin)_IntellectualGirl","language":"Chinese (Mandarin)","name":"Intellectual Girl"},
      {"voiceId":"Chinese (Mandarin)_Warm_HeartedGirl","language":"Chinese (Mandarin)","name":"Warm-hearted Girl"},
      {"voiceId":"Chinese (Mandarin)_Laid_BackGirl","language":"Chinese (Mandarin)","name":"Laid-back Girl"},
      {"voiceId":"Chinese (Mandarin)_ExplorativeGirl","language":"Chinese (Mandarin)","name":"Explorative Girl"},
      {"voiceId":"Chinese (Mandarin)_Warm-HeartedAunt","language":"Chinese (Mandarin)","name":"Warm-hearted Aunt"},
      {"voiceId":"Chinese (Mandarin)_BashfulGirl","language":"Chinese (Mandarin)","name":"Bashful Girl"},
      {"voiceId":"Japanese_IntellectualSenior","language":"Japanese","name":"Intellectual Senior"},
      {"voiceId":"Japanese_DecisivePrincess","language":"Japanese","name":"Decisive Princess"},
      {"voiceId":"Japanese_LoyalKnight","language":"Japanese","name":"Loyal Knight"},
      {"voiceId":"Japanese_DominantMan","language":"Japanese","name":"Dominant Man"},
      {"voiceId":"Japanese_SeriousCommander","language":"Japanese","name":"Serious Commander"},
      {"voiceId":"Japanese_ColdQueen","language":"Japanese","name":"Cold Queen"},
      {"voiceId":"Japanese_DependableWoman","language":"Japanese","name":"Dependable Woman"},
      {"voiceId":"Japanese_GentleButler","language":"Japanese","name":"Gentle Butler"},
      {"voiceId":"Japanese_KindLady","language":"Japanese","name":"Kind Lady"},
      {"voiceId":"Japanese_CalmLady","language":"Japanese","name":"Calm Lady"},
      {"voiceId":"Japanese_OptimisticYouth","language":"Japanese","name":"Optimistic Youth"},
      {"voiceId":"Japanese_GenerousIzakayaOwner","language":"Japanese","name":"Generous Izakaya Owner"},
      {"voiceId":"Japanese_SportyStudent","language":"Japanese","name":"Sporty Student"},
      {"voiceId":"Japanese_InnocentBoy","language":"Japanese","name":"Innocent Boy"},
      {"voiceId":"Japanese_GracefulMaiden","language":"Japanese","name":"Graceful Maiden"},
      {"voiceId":"Cantonese_ProfessionalHost (F)","language":"Cantonese","name":"Professional Female Host"},
      {"voiceId":"Cantonese_GentleLady","language":"Cantonese","name":"Gentle Lady"},
      {"voiceId":"Cantonese_ProfessionalHost (M)","language":"Cantonese","name":"Professional Male Host"},
      {"voiceId":"Cantonese_PlayfulMan","language":"Cantonese","name":"Playful Man"},
      {"voiceId":"Cantonese_CuteGirl","language":"Cantonese","name":"Cute Girl"},
      {"voiceId":"Cantonese_KindWoman","language":"Cantonese","name":"Kind Woman"},
      {"voiceId":"Korean_AirheadedGirl","language":"Korean","name":"Airheaded Girl"},
      {"voiceId":"Korean_AthleticGirl","language":"Korean","name":"Athletic Girl"},
      {"voiceId":"Korean_AthleticStudent","language":"Korean","name":"Athletic Student"},
      {"voiceId":"Korean_BraveAdventurer","language":"Korean","name":"Brave Adventurer"},
      {"voiceId":"Korean_BraveFemaleWarrior","language":"Korean","name":"Brave Female Warrior"},
      {"voiceId":"Korean_BraveYouth","language":"Korean","name":"Brave Youth"},
      {"voiceId":"Korean_CalmGentleman","language":"Korean","name":"Calm Gentleman"},
      {"voiceId":"Korean_CalmLady","language":"Korean","name":"Calm Lady"},
      {"voiceId":"Korean_CaringWoman","language":"Korean","name":"Caring Woman"},
      {"voiceId":"Korean_CharmingElderSister","language":"Korean","name":"Charming Elder Sister"},
      {"voiceId":"Korean_CharmingSister","language":"Korean","name":"Charming Sister"},
      {"voiceId":"Korean_CheerfulBoyfriend","language":"Korean","name":"Cheerful Boyfriend"},
      {"voiceId":"Korean_CheerfulCoolJunior","language":"Korean","name":"Cheerful Cool Junior"},
      {"voiceId":"Korean_CheerfulLittleSister","language":"Korean","name":"Cheerful Little Sister"},
      {"voiceId":"Korean_ChildhoodFriendGirl","language":"Korean","name":"Childhood Friend Girl"},
      {"voiceId":"Korean_CockyGuy","language":"Korean","name":"Cocky Guy"},
      {"voiceId":"Korean_ColdGirl","language":"Korean","name":"Cold Girl"},
      {"voiceId":"Korean_ColdYoungMan","language":"Korean","name":"Cold Young Man"},
      {"voiceId":"Korean_ConfidentBoss","language":"Korean","name":"Confident Boss"},
      {"voiceId":"Korean_ConsiderateSenior","language":"Korean","name":"Considerate Senior"},
      {"voiceId":"Korean_DecisiveQueen","language":"Korean","name":"Decisive Queen"},
      {"voiceId":"Korean_DominantMan","language":"Korean","name":"Dominant Man"},
      {"voiceId":"Korean_ElegantPrincess","language":"Korean","name":"Elegant Princess"},
      {"voiceId":"Korean_EnchantingSister","language":"Korean","name":"Enchanting Sister"},
      {"voiceId":"Korean_EnthusiasticTeen","language":"Korean","name":"Enthusiastic Teen"},
      {"voiceId":"Korean_FriendlyBigSister","language":"Korean","name":"Friendly Big Sister"},
      {"voiceId":"Korean_GentleBoss","language":"Korean","name":"Gentle Boss"},
      {"voiceId":"Korean_GentleWoman","language":"Korean","name":"Gentle Woman"},
      {"voiceId":"Korean_HaughtyLady","language":"Korean","name":"Haughty Lady"},
      {"voiceId":"Korean_InnocentBoy","language":"Korean","name":"Innocent Boy"},
      {"voiceId":"Korean_IntellectualMan","language":"Korean","name":"Intellectual Man"},
      {"voiceId":"Korean_IntellectualSenior","language":"Korean","name":"Intellectual Senior"},
      {"voiceId":"Korean_LonelyWarrior","language":"Korean","name":"Lonely Warrior"},
      {"voiceId":"Korean_MatureLady","language":"Korean","name":"Mature Lady"},
      {"voiceId":"Korean_MysteriousGirl","language":"Korean","name":"Mysterious Girl"},
      {"voiceId":"Korean_OptimisticYouth","language":"Korean","name":"Optimistic Youth"},
      {"voiceId":"Korean_PlayboyCharmer","language":"Korean","name":"Playboy Charmer"},
      {"voiceId":"Korean_PossessiveMan","language":"Korean","name":"Possessive Man"},
      {"voiceId":"Korean_QuirkyGirl","language":"Korean","name":"Quirky Girl"},
      {"voiceId":"Korean_ReliableSister","language":"Korean","name":"Reliable Sister"},
      {"voiceId":"Korean_ReliableYouth","language":"Korean","name":"Reliable Youth"},
      {"voiceId":"Korean_SassyGirl","language":"Korean","name":"Sassy Girl"},
      {"voiceId":"Korean_ShyGirl","language":"Korean","name":"Shy Girl"},
      {"voiceId":"Korean_SoothingLady","language":"Korean","name":"Soothing Lady"},
      {"voiceId":"Korean_StrictBoss","language":"Korean","name":"Strict Boss"},
      {"voiceId":"Korean_SweetGirl","language":"Korean","name":"Sweet Girl"},
      {"voiceId":"Korean_ThoughtfulWoman","language":"Korean","name":"Thoughtful Woman"},
      {"voiceId":"Korean_WiseElf","language":"Korean","name":"Wise Elf"},
      {"voiceId":"Korean_WiseTeacher","language":"Korean","name":"Wise Teacher"},
      {"voiceId":"Spanish_SereneWoman","language":"Spanish","name":"Serene Woman"},
      {"voiceId":"Spanish_MaturePartner","language":"Spanish","name":"Mature Partner"},
      {"voiceId":"Spanish_CaptivatingStoryteller","language":"Spanish","name":"Captivating Storyteller"},
      {"voiceId":"Spanish_Narrator","language":"Spanish","name":"Narrator"},
      {"voiceId":"Spanish_WiseScholar","language":"Spanish","name":"Wise Scholar"},
      {"voiceId":"Spanish_Kind-heartedGirl","language":"Spanish","name":"Kind-hearted Girl"},
      {"voiceId":"Spanish_DeterminedManager","language":"Spanish","name":"Determined Manager"},
      {"voiceId":"Spanish_BossyLeader","language":"Spanish","name":"Bossy Leader"},
      {"voiceId":"Spanish_ReservedYoungMan","language":"Spanish","name":"Reserved Young Man"},
      {"voiceId":"Spanish_ConfidentWoman","language":"Spanish","name":"Confident Woman"},
      {"voiceId":"Spanish_ThoughtfulMan","language":"Spanish","name":"Thoughtful Man"},
      {"voiceId":"Spanish_Strong-WilledBoy","language":"Spanish","name":"Strong-willed Boy"},
      {"voiceId":"Spanish_SophisticatedLady","language":"Spanish","name":"Sophisticated Lady"},
      {"voiceId":"Spanish_RationalMan","language":"Spanish","name":"Rational Man"},
      {"voiceId":"Spanish_AnimeCharacter","language":"Spanish","name":"Anime Character"},
      {"voiceId":"Spanish_Deep-tonedMan","language":"Spanish","name":"Deep-toned Man"},
      {"voiceId":"Spanish_Fussyhostess","language":"Spanish","name":"Fussy hostess"},
      {"voiceId":"Spanish_SincereTeen","language":"Spanish","name":"Sincere Teen"},
      {"voiceId":"Spanish_FrankLady","language":"Spanish","name":"Frank Lady"},
      {"voiceId":"Spanish_Comedian","language":"Spanish","name":"Comedian"},
      {"voiceId":"Spanish_Debator","language":"Spanish","name":"Debator"},
      {"voiceId":"Spanish_ToughBoss","language":"Spanish","name":"Tough Boss"},
      {"voiceId":"Spanish_Wiselady","language":"Spanish","name":"Wise Lady"},
      {"voiceId":"Spanish_Steadymentor","language":"Spanish","name":"Steady Mentor"},
      {"voiceId":"Spanish_Jovialman","language":"Spanish","name":"Jovial Man"},
      {"voiceId":"Spanish_SantaClaus","language":"Spanish","name":"Santa Claus"},
      {"voiceId":"Spanish_Rudolph","language":"Spanish","name":"Rudolph"},
      {"voiceId":"Spanish_Intonategirl","language":"Spanish","name":"Intonate Girl"},
      {"voiceId":"Spanish_Arnold","language":"Spanish","name":"Arnold"},
      {"voiceId":"Spanish_Ghost","language":"Spanish","name":"Ghost"},
      {"voiceId":"Spanish_HumorousElder","language":"Spanish","name":"Humorous Elder"},
      {"voiceId":"Spanish_EnergeticBoy","language":"Spanish","name":"Energetic Boy"},
      {"voiceId":"Spanish_WhimsicalGirl","language":"Spanish","name":"Whimsical Girl"},
      {"voiceId":"Spanish_StrictBoss","language":"Spanish","name":"Strict Boss"},
      {"voiceId":"Spanish_ReliableMan","language":"Spanish","name":"Reliable Man"},
      {"voiceId":"Spanish_SereneElder","language":"Spanish","name":"Serene Elder"},
      {"voiceId":"Spanish_AngryMan","language":"Spanish","name":"Angry Man"},
      {"voiceId":"Spanish_AssertiveQueen","language":"Spanish","name":"Assertive Queen"},
      {"voiceId":"Spanish_CaringGirlfriend","language":"Spanish","name":"Caring Girlfriend"},
      {"voiceId":"Spanish_PowerfulSoldier","language":"Spanish","name":"Powerful Soldier"},
      {"voiceId":"Spanish_PassionateWarrior","language":"Spanish","name":"Passionate Warrior"},
      {"voiceId":"Spanish_ChattyGirl","language":"Spanish","name":"Chatty Girl"},
      {"voiceId":"Spanish_RomanticHusband","language":"Spanish","name":"Romantic Husband"},
      {"voiceId":"Spanish_CompellingGirl","language":"Spanish","name":"Compelling Girl"},
      {"voiceId":"Spanish_PowerfulVeteran","language":"Spanish","name":"Powerful Veteran"},
      {"voiceId":"Spanish_SensibleManager","language":"Spanish","name":"Sensible Manager"},
      {"voiceId":"Spanish_ThoughtfulLady","language":"Spanish","name":"Thoughtful Lady"},
      {"voiceId":"Portuguese_SentimentalLady","language":"Portuguese","name":"Sentimental Lady"},
      {"voiceId":"Portuguese_BossyLeader","language":"Portuguese","name":"Bossy Leader"},
      {"voiceId":"Portuguese_Wiselady","language":"Portuguese","name":"Wise lady"},
      {"voiceId":"Portuguese_Strong-WilledBoy","language":"Portuguese","name":"Strong-willed Boy"},
      {"voiceId":"Portuguese_Deep-VoicedGentleman","language":"Portuguese","name":"Deep-voiced Gentleman"},
      {"voiceId":"Portuguese_UpsetGirl","language":"Portuguese","name":"Upset Girl"},
      {"voiceId":"Portuguese_PassionateWarrior","language":"Portuguese","name":"Passionate Warrior"},
      {"voiceId":"Portuguese_AnimeCharacter","language":"Portuguese","name":"Anime Character"},
      {"voiceId":"Portuguese_ConfidentWoman","language":"Portuguese","name":"Confident Woman"},
      {"voiceId":"Portuguese_AngryMan","language":"Portuguese","name":"Angry Man"},
      {"voiceId":"Portuguese_CaptivatingStoryteller","language":"Portuguese","name":"Captivating Storyteller"},
      {"voiceId":"Portuguese_Godfather","language":"Portuguese","name":"Godfather"},
      {"voiceId":"Portuguese_ReservedYoungMan","language":"Portuguese","name":"Reserved Young Man"},
      {"voiceId":"Portuguese_SmartYoungGirl","language":"Portuguese","name":"Smart Young Girl"},
      {"voiceId":"Portuguese_Kind-heartedGirl","language":"Portuguese","name":"Kind-hearted Girl"},
      {"voiceId":"Portuguese_Pompouslady","language":"Portuguese","name":"Pompous lady"},
      {"voiceId":"Portuguese_Grinch","language":"Portuguese","name":"Grinch"},
      {"voiceId":"Portuguese_Debator","language":"Portuguese","name":"Debator"},
      {"voiceId":"Portuguese_SweetGirl","language":"Portuguese","name":"Sweet Girl"},
      {"voiceId":"Portuguese_AttractiveGirl","language":"Portuguese","name":"Attractive Girl"},
      {"voiceId":"Portuguese_ThoughtfulMan","language":"Portuguese","name":"Thoughtful Man"},
      {"voiceId":"Portuguese_PlayfulGirl","language":"Portuguese","name":"Playful Girl"},
      {"voiceId":"Portuguese_GorgeousLady","language":"Portuguese","name":"Gorgeous Lady"},
      {"voiceId":"Portuguese_LovelyLady","language":"Portuguese","name":"Lovely Lady"},
      {"voiceId":"Portuguese_SereneWoman","language":"Portuguese","name":"Serene Woman"},
      {"voiceId":"Portuguese_SadTeen","language":"Portuguese","name":"Sad Teen"},
      {"voiceId":"Portuguese_MaturePartner","language":"Portuguese","name":"Mature Partner"},
      {"voiceId":"Portuguese_Comedian","language":"Portuguese","name":"Comedian"},
      {"voiceId":"Portuguese_NaughtySchoolgirl","language":"Portuguese","name":"Naughty Schoolgirl"},
      {"voiceId":"Portuguese_Narrator","language":"Portuguese","name":"Narrator"},
      {"voiceId":"Portuguese_ToughBoss","language":"Portuguese","name":"Tough Boss"},
      {"voiceId":"Portuguese_Fussyhostess","language":"Portuguese","name":"Fussy hostess"},
      {"voiceId":"Portuguese_Dramatist","language":"Portuguese","name":"Dramatist"},
      {"voiceId":"Portuguese_Steadymentor","language":"Portuguese","name":"Steady Mentor"},
      {"voiceId":"Portuguese_Jovialman","language":"Portuguese","name":"Jovial Man"},
      {"voiceId":"Portuguese_CharmingQueen","language":"Portuguese","name":"Charming Queen"},
      {"voiceId":"Portuguese_SantaClaus","language":"Portuguese","name":"Santa Claus"},
      {"voiceId":"Portuguese_Rudolph","language":"Portuguese","name":"Rudolph"},
      {"voiceId":"Portuguese_Arnold","language":"Portuguese","name":"Arnold"},
      {"voiceId":"Portuguese_CharmingSanta","language":"Portuguese","name":"Charming Santa"},
      {"voiceId":"Portuguese_CharmingLady","language":"Portuguese","name":"Charming Lady"},
      {"voiceId":"Portuguese_Ghost","language":"Portuguese","name":"Ghost"},
      {"voiceId":"Portuguese_HumorousElder","language":"Portuguese","name":"Humorous Elder"},
      {"voiceId":"Portuguese_CalmLeader","language":"Portuguese","name":"Calm Leader"},
      {"voiceId":"Portuguese_GentleTeacher","language":"Portuguese","name":"Gentle Teacher"},
      {"voiceId":"Portuguese_EnergeticBoy","language":"Portuguese","name":"Energetic Boy"},
      {"voiceId":"Portuguese_ReliableMan","language":"Portuguese","name":"Reliable Man"},
      {"voiceId":"Portuguese_SereneElder","language":"Portuguese","name":"Serene Elder"},
      {"voiceId":"Portuguese_GrimReaper","language":"Portuguese","name":"Grim Reaper"},
      {"voiceId":"Portuguese_AssertiveQueen","language":"Portuguese","name":"Assertive Queen"},
      {"voiceId":"Portuguese_WhimsicalGirl","language":"Portuguese","name":"Whimsical Girl"},
      {"voiceId":"Portuguese_StressedLady","language":"Portuguese","name":"Stressed Lady"},
      {"voiceId":"Portuguese_FriendlyNeighbor","language":"Portuguese","name":"Friendly Neighbor"},
      {"voiceId":"Portuguese_CaringGirlfriend","language":"Portuguese","name":"Caring Girlfriend"},
      {"voiceId":"Portuguese_PowerfulSoldier","language":"Portuguese","name":"Powerful Soldier"},
      {"voiceId":"Portuguese_FascinatingBoy","language":"Portuguese","name":"Fascinating Boy"},
      {"voiceId":"Portuguese_RomanticHusband","language":"Portuguese","name":"Romantic Husband"},
      {"voiceId":"Portuguese_StrictBoss","language":"Portuguese","name":"Strict Boss"},
      {"voiceId":"Portuguese_InspiringLady","language":"Portuguese","name":"Inspiring Lady"},
      {"voiceId":"Portuguese_PlayfulSpirit","language":"Portuguese","name":"Playful Spirit"},
      {"voiceId":"Portuguese_ElegantGirl","language":"Portuguese","name":"Elegant Girl"},
      {"voiceId":"Portuguese_CompellingGirl","language":"Portuguese","name":"Compelling Girl"},
      {"voiceId":"Portuguese_PowerfulVeteran","language":"Portuguese","name":"Powerful Veteran"},
      {"voiceId":"Portuguese_SensibleManager","language":"Portuguese","name":"Sensible Manager"},
      {"voiceId":"Portuguese_ThoughtfulLady","language":"Portuguese","name":"Thoughtful Lady"},
      {"voiceId":"Portuguese_TheatricalActor","language":"Portuguese","name":"Theatrical Actor"},
      {"voiceId":"Portuguese_FragileBoy","language":"Portuguese","name":"Fragile Boy"},
      {"voiceId":"Portuguese_ChattyGirl","language":"Portuguese","name":"Chatty Girl"},
      {"voiceId":"Portuguese_Conscientiousinstructor","language":"Portuguese","name":"Conscientious Instructor"},
      {"voiceId":"Portuguese_RationalMan","language":"Portuguese","name":"Rational Man"},
      {"voiceId":"Portuguese_WiseScholar","language":"Portuguese","name":"Wise Scholar"},
      {"voiceId":"Portuguese_FrankLady","language":"Portuguese","name":"Frank Lady"},
      {"voiceId":"Portuguese_DeterminedManager","language":"Portuguese","name":"Determined Manager"},
      {"voiceId":"French_Male_Speech_New","language":"French","name":"Level-Headed Man"},
      {"voiceId":"French_Female_News Anchor","language":"French","name":"Patient Female Presenter"},
      {"voiceId":"French_CasualMan","language":"French","name":"Casual Man"},
      {"voiceId":"French_MovieLeadFemale","language":"French","name":"Movie Lead Female"},
      {"voiceId":"French_FemaleAnchor","language":"French","name":"Female Anchor"},
      {"voiceId":"French_MaleNarrator","language":"French","name":"Male Narrator"},
      {"voiceId":"Indonesian_SweetGirl","language":"Indonesian","name":"Sweet Girl"},
      {"voiceId":"Indonesian_ReservedYoungMan","language":"Indonesian","name":"Reserved Young Man"},
      {"voiceId":"Indonesian_CharmingGirl","language":"Indonesian","name":"Charming Girl"},
      {"voiceId":"Indonesian_CalmWoman","language":"Indonesian","name":"Calm Woman"},
      {"voiceId":"Indonesian_ConfidentWoman","language":"Indonesian","name":"Confident Woman"},
      {"voiceId":"Indonesian_CaringMan","language":"Indonesian","name":"Caring Man"},
      {"voiceId":"Indonesian_BossyLeader","language":"Indonesian","name":"Bossy Leader"},
      {"voiceId":"Indonesian_DeterminedBoy","language":"Indonesian","name":"Determined Boy"},
      {"voiceId":"Indonesian_GentleGirl","language":"Indonesian","name":"Gentle Girl"},
      {"voiceId":"German_FriendlyMan","language":"German","name":"Friendly Man"},
      {"voiceId":"German_SweetLady","language":"German","name":"Sweet Lady"},
      {"voiceId":"German_PlayfulMan","language":"German","name":"Playful Man"},
      {"voiceId":"Russian_HandsomeChildhoodFriend","language":"Russian","name":"Handsome Childhood Friend"},
      {"voiceId":"Russian_BrightHeroine","language":"Russian","name":"Bright Queen"},
      {"voiceId":"Russian_AmbitiousWoman","language":"Russian","name":"Ambitious Woman"},
      {"voiceId":"Russian_ReliableMan","language":"Russian","name":"Reliable Man"},
      {"voiceId":"Russian_CrazyQueen","language":"Russian","name":"Crazy Girl"},
      {"voiceId":"Russian_PessimisticGirl","language":"Russian","name":"Pessimistic Girl"},
      {"voiceId":"Russian_AttractiveGuy","language":"Russian","name":"Attractive Guy"},
      {"voiceId":"Russian_Bad-temperedBoy","language":"Russian","name":"Bad-tempered Boy"},
      {"voiceId":"Italian_BraveHeroine","language":"Italian","name":"Brave Heroine"},
      {"voiceId":"Italian_Narrator","language":"Italian","name":"Narrator"},
      {"voiceId":"Italian_WanderingSorcerer","language":"Italian","name":"Wandering Sorcerer"},
      {"voiceId":"Italian_DiligentLeader","language":"Italian","name":"Diligent Leader"},
      {"voiceId":"Dutch_kindhearted_girl","language":"Dutch","name":"Kind-hearted girl"},
      {"voiceId":"Dutch_bossy_leader","language":"Dutch","name":"Bossy leader"},
      {"voiceId":"Vietnamese_kindhearted_girl","language":"Vietnamese","name":"Kind-hearted girl"},
      {"voiceId":"Arabic_CalmWoman","language":"Arabic","name":"Calm Woman"},
      {"voiceId":"Arabic_FriendlyGuy","language":"Arabic","name":"Friendly Guy"},
      {"voiceId":"Turkish_CalmWoman","language":"Turkish","name":"Calm Woman"},
      {"voiceId":"Turkish_Trustworthyman","language":"Turkish","name":"Trustworthy man"},
      {"voiceId":"Ukrainian_CalmWoman","language":"Ukrainian","name":"Calm Woman"},
      {"voiceId":"Ukrainian_WiseScholar","language":"Ukrainian","name":"Wise Scholar"},
      {"voiceId":"Thai_male_1_sample8","language":"Thai","name":"Serene Man"},
      {"voiceId":"Thai_male_2_sample2","language":"Thai","name":"Friendly Man"},
      {"voiceId":"Thai_female_1_sample1","language":"Thai","name":"Confident Woman"},
      {"voiceId":"Thai_female_2_sample2","language":"Thai","name":"Energetic Woman"},
      {"voiceId":"Polish_male_1_sample4","language":"Polish","name":"Male Narrator"},
      {"voiceId":"Polish_male_2_sample3","language":"Polish","name":"Male Anchor"},
      {"voiceId":"Polish_female_1_sample1","language":"Polish","name":"Calm Woman"},
      {"voiceId":"Polish_female_2_sample3","language":"Polish","name":"Casual Woman"},
      {"voiceId":"Romanian_male_1_sample2","language":"Romanian","name":"Reliable Man"},
      {"voiceId":"Romanian_male_2_sample1","language":"Romanian","name":"Energetic Youth"},
      {"voiceId":"Romanian_female_1_sample4","language":"Romanian","name":"Optimistic Youth"},
      {"voiceId":"Romanian_female_2_sample1","language":"Romanian","name":"Gentle Woman"},
      {"voiceId":"greek_male_1a_v1","language":"Greek","name":"Thoughtful Mentor"},
      {"voiceId":"Greek_female_1_sample1","language":"Greek","name":"Gentle Lady"},
      {"voiceId":"Greek_female_2_sample3","language":"Greek","name":"Girl Next Door"},
      {"voiceId":"czech_male_1_v1","language":"Czech","name":"Assured Presenter"},
      {"voiceId":"czech_female_5_v7","language":"Czech","name":"Steadfast Narrator"},
      {"voiceId":"czech_female_2_v2","language":"Czech","name":"Elegant Lady"},
      {"voiceId":"finnish_male_3_v1","language":"Finnish","name":"Upbeat Man"},
      {"voiceId":"finnish_male_1_v2","language":"Finnish","name":"Friendly Boy"},
      {"voiceId":"finnish_female_4_v1","language":"Finnish","name":"Assetive Woman"},
      {"voiceId":"hindi_male_1_v2","language":"Hindi","name":"Trustworthy Advisor"},
      {"voiceId":"hindi_female_2_v1","language":"Hindi","name":"Tranquil Woman"},
      {"voiceId":"hindi_female_1_v2","language":"Hindi","name":"News Anchor"},
    ];
    // feishu-system-voices:end

    /** 按语言分组音色：普通话组在最前，其余按首次出现顺序。 */
    const VOICE_GROUPS = (() => {
      const groups = new Map();
      for (const voice of MINIMAX_VOICES) {
        if (!groups.has(voice.language)) groups.set(voice.language, []);
        groups.get(voice.language).push(voice);
      }
      const first = groups.get('Chinese (Mandarin)');
      const rest = [...groups.entries()].filter(([language]) => language !== 'Chinese (Mandarin)');
      return [
        ...(first === undefined ? [] : [{ language: 'Chinese (Mandarin)', voices: first }]),
        ...rest.map(([language, entries]) => ({ language, voices: entries })),
      ];
    })();

    /** 音色下拉选项：当前值不在官方清单时，最前面加一个“自定义”项。 */
    function buildVoiceOptions(current, t) {
      const options = [];
      const known = MINIMAX_VOICES.some((voice) => voice.voiceId === current);
      if (current !== '' && !known) {
        options.push(h('option', { key: 'custom', value: current }, t('field.output.tts.voiceCustom', { v: current })));
      }
      for (const group of VOICE_GROUPS) {
        options.push(h('optgroup', { key: group.language, label: group.language },
          group.voices.map((voice) => h('option', { key: voice.voiceId, value: voice.voiceId }, voice.name))));
      }
      return options;
    }

    /* ---------- 词典 ---------- */
    const zh = {
      'panel.label': '飞书 Bot',
      'page.title': '飞书 Bot 管理',
      'page.subtitle': '通过飞书长连接接收机器人消息，并投递到绑定的 DSH 会话；回复自动发回原飞书会话。',
      'status.title': '长连接状态',
      'status.summary.connected': '{c}/{n} 个 Bot 已连接',
      'status.summary.noneEnabled': '未启用任何 Bot',
      'status.credential.default': 'lark-cli 默认配置',
      'status.cliMissing': '未找到 lark-cli，请确认已安装官方飞书插件（@deepseek-ai/dsh-feishu）',
      'status.hint': '每个 Bot 独立维持飞书长连接：上方徽章汇总已连接数量，列表中每行显示各自状态。可为每个 Bot 配置 App ID 与 App Secret；留空时回退本机 lark-cli 默认账号。',
      'runtime.connected': '已连接',
      'runtime.starting': '连接中',
      'runtime.reconnecting': '重连中',
      'runtime.stopped': '未运行',
      'runtime.error': '连接错误',
      'field.enabled': '启用飞书长连接',
      'field.enabled.hint': '启用后插件立即建立飞书事件长连接；停用后断开连接，飞书发来的消息不再进入 DSH。',
      'field.replyMode': '回复输出方式',
      'field.replyMode.text': '普通文本（一次性发送）',
      'field.replyMode.stream': '流式卡片（CardKit 逐段输出）',
      'field.replyMode.hint': '普通文本：收到时给提问消息加 Get 表情回应，本轮结束后整条发送；流式卡片：生成过程中持续更新同一张卡片，需要飞书应用具备 cardkit:card:write 权限；卡片创建或更新失败时自动回退为普通文本并改用表情回应。',
      'field.group.trigger': '群聊回复触发方式',
      'field.group.trigger.mention': '仅 @ 我时回复（推荐）',
      'field.group.trigger.all': '回复群内所有消息',
      'field.group.trigger.off': '不回复群聊（仅私聊）',
      'field.group.trigger.hint': '仅 @ 我：群聊里只有 @ 当前 Bot 的消息才交给它回答（仍是按飞书应用权限实际推送过来的消息）；回复所有消息：只要能收到群消息就每条都回，需要应用开通群全量消息权限，且容易刷屏；不回复群聊：忽略所有群消息，只保留私聊。',
      'field.group.discussion': '群讨论角色',
      'field.group.discussion.off': '不参与群讨论',
      'field.group.discussion.participant': '参与讨论',
      'field.group.discussion.host': '主持讨论（可发起并总结）',
      'field.group.discussion.hint': '群讨论由插件协调器统一编排：用户在群里 @ 一位「主持讨论」的 Bot 并发送「/讨论 <议题>」后，主持人开场、群内已开启讨论角色的成员依次发言（每条消息自动 @ 下一位），最后由主持人总结并 @ 发起人。需要各 Bot 都在群内；参与者默认取群内已开启讨论角色的成员（最多 3 人），在 /讨论 消息里 @ 指定成员时以指定为准（最多 6 人）。不依赖其他 Bot 开通互相 @ 的事件权限；参与 Bot 需要具备在群内发送消息的权限，主持 Bot 还需要读取群成员列表的权限。',
      'field.output': '多模态输出',
      'field.output.enabled': '启用文件与语音输出',
      'field.output.fileTypes': '允许发送的文件类型（逗号分隔）',
      'field.output.hint': '助手通过 present 交付的本地文件，或回复中以 Markdown 图片展示的本地图片，只有扩展名在白名单中才会发送到飞书：png / jpg / jpeg / gif / webp / bmp / ico / tiff 按图片消息，opus / ogg 按语音消息，mp4 / mov / m4v / webm 优先按视频消息（需 ffmpeg 生成封面）否则按文件消息，其余按文件消息。飞书上限：图片 10MB、文件 30MB。清空表示不发送文件。',
      'field.output.tts.enabled': '同时发送 TTS 语音（MiniMax）',
      'field.output.tts.voiceId': 'TTS 音色',
      'field.output.tts.voiceCustom': '当前 {v}（自定义）',
      'field.output.tts.hint': '把最终文本回复合成语音，音色从 MiniMax 官方音色清单中选择。飞书里可用 /tts on|only|off 按会话切换输出模式：文本+语音（默认）、仅语音（不发文本，语音失败自动回退文本）、纯文本。需要 MiniMax API Key（默认凭据名 MINIMAX_API_KEY）；有带 libopus 的 ffmpeg 时发原生语音消息，否则发送 MP3 文件。默认关闭，开启后每轮回复都会合成语音。',
      'field.appId': 'App ID',
      'field.appId.placeholder': '例如 cli_a1b2c3d4e5f6g7h8',
      'field.appSecret': 'App Secret',
      'field.appSecret.placeholder': '请输入 App Secret',
      'field.appSecret.keep': '已配置，留空表示不修改',
      'list.title': '飞书 Bot 列表',
      'list.empty': '还没有飞书 Bot',
      'list.emptyHint': '点击右上角“新建 Bot”添加第一个机器人配置。',
      'confirm.delete': '确定删除该 Bot？同时会清除其已保存的 App Secret。',
      'action.new': '新建 Bot',
      'action.edit': '编辑',
      'action.delete': '删除',
      'action.toggle.on': '启用',
      'action.toggle.off': '停用',
      'badge.enabled.on': '已启用',
      'badge.enabled.off': '已停用',
      'badge.secret.default': 'lark-cli 默认配置',
      'badge.model': '模型：{v}',
      'badge.reasoning': '推理：{v}',
      'badge.workspace': '工作区：{v}',
      'badge.skills': '技能 {n}',
      'badge.skills.all': '技能：全部',
      'badge.tools': '工具 {n}',
      'badge.tools.all': '工具：全部',
      'field.name': 'Bot 名称',
      'field.name.placeholder': '例如：值班助手',
      'field.secret.clear': '清除已保存的 App Secret（回退 lark-cli 默认配置）',
      'badge.output': '输出 {n} 类',
      'badge.output.off': '输出已关闭',
      'badge.output.tts': 'TTS 语音',
      'field.skills': '可用技能',
      'field.skills.hint': '不勾选 = 该机器人可使用全部可感知技能；勾选后仅启用所选。注意：当前 DSH 技能注册表暂不支持按会话收窄技能目录，该配置保存后用于展示与后续版本限制。',
      'field.credentials.hint': 'App ID 与 App Secret 来自飞书开放平台的应用；保存后插件用它们建立长连接并发送回复（应用需已开通机器人能力并订阅 im.message.receive_v1 事件）。两项都留空并保存 = 清除已保存的凭据，改用 lark-cli 默认配置。App Secret 仅保存在本机凭据库，不写入配置文件。',
      'badge.secret.on': 'App Secret 已配置',
      'badge.secret.off': 'App Secret 未配置',
      'field.prompt': '系统提示词',
      'field.prompt.placeholder': '该机器人的系统提示词，留空使用默认',
      'field.model': '模型',
      'field.model.none': '跟随默认模型',
      'field.reasoningEffort': '推理级别',
      'field.reasoningEffort.hint': '所选模型支持的推理强度档位；新建 Bot 默认 max（最大推理强度）。',
      'field.reasoningEffort.noModel': '选择模型后可设置推理级别',
      'field.reasoningEffort.unsupported': '该模型不支持推理级别',
      'field.reasoningEffort.unknownModel': '当前模型不在可用目录中，推理级别按已保存配置显示',
      'field.workspace': '绑定工作区',
      'field.workspace.none': '不绑定工作区',
      'field.tools': '可用工具',
      'field.tools.hint': '不勾选 = 该机器人可使用全部可感知工具；勾选后仅启用所选。技能始终使用 DSH 全部可感知技能。',
      'select.all': '全部（未限制）',
      'select.hint': '不勾选 = 拥有全部可感知条目；勾选后仅启用所选。',
      'select.clear': '清空选择（恢复全部）',
      'select.empty': '当前没有可选项',
      'selected.count': '已选 {n} 项（共 {total} 项）',
      'action.save': '保存',
      'action.cancel': '取消',
      'action.back': '返回',
      'state.loading': '正在加载…',
      'state.saving': '正在保存…',
      'notice.saved': '已保存。插件配置已更新并重新加载。',
      'error.load': '加载失败',
      'error.save': '保存失败',
      'hint.newCommand': '在飞书中给机器人发消息即可开始对话；发送 /new（或 /reset、/新会话）开启新的 DSH 会话；开启 TTS 后可用 /tts on|only|off 切换语音模式。',
    };
    const en = {
      'panel.label': 'Feishu bot',
      'page.title': 'Feishu bot manager',
      'page.subtitle': 'Receives bot messages over a Feishu long connection, delivers them to the bound DSH session, and sends replies back to the original chat.',
      'status.title': 'Long connection',
      'status.summary.connected': '{c}/{n} bots connected',
      'status.summary.noneEnabled': 'No bots enabled',
      'status.credential.default': 'lark-cli default config',
      'status.cliMissing': 'lark-cli was not found; install the official Feishu plugin (@deepseek-ai/dsh-feishu)',
      'status.hint': 'Each bot keeps its own Feishu long connection: the badge above summarizes connected bots and each list row shows its own state. Configure App ID and App Secret per bot; leave both empty to fall back to the default lark-cli account.',
      'runtime.connected': 'Connected',
      'runtime.starting': 'Connecting',
      'runtime.reconnecting': 'Reconnecting',
      'runtime.stopped': 'Not running',
      'runtime.error': 'Connection error',
      'field.enabled': 'Enable Feishu long connection',
      'field.enabled.hint': 'When enabled the plugin opens the Feishu event long connection immediately; when disabled it disconnects and Feishu messages no longer reach DSH.',
      'field.replyMode': 'Reply output mode',
      'field.replyMode.text': 'Plain text (one-shot)',
      'field.replyMode.stream': 'Streaming card (CardKit progressive output)',
      'field.replyMode.hint': 'Plain text adds a Get reaction to your question, then sends the full reply once the turn ends. Streaming card keeps updating one card as the answer is generated; it requires the Feishu app to have the cardkit:card:write permission and falls back to plain text (with the Get reaction) if card creation or updates fail.',
      'field.group.trigger': 'Group reply trigger',
      'field.group.trigger.mention': 'Only when mentioned (recommended)',
      'field.group.trigger.all': 'Reply to every group message',
      'field.group.trigger.off': 'No group replies (direct messages only)',
      'field.group.trigger.hint': 'Only when mentioned: in groups, only messages that @ this bot are handed to it (still limited to messages Feishu actually pushes); reply to every message: reply to every group message received, requires full group message permission and can flood the chat; no group replies: ignore all group messages and keep direct messages only.',
      'field.group.discussion': 'Group discussion role',
      'field.group.discussion.off': 'Not participating',
      'field.group.discussion.participant': 'Participant',
      'field.group.discussion.host': 'Host (can start and summarize)',
      'field.group.discussion.hint': 'Group discussions are orchestrated by the plugin: after a user @s a Host bot with "/讨论 <topic>", the host opens, participating bots speak in turn (each message @s the next member), and the host summarizes and @s the requester. All bots must be in the group. Participants default to group bots with a discussion role (up to 3), or the bots explicitly @ed in the /讨论 message (up to 6). This does not rely on bots receiving other bots\' mentions; participants need permission to send messages in the group, and the host also needs to read the group member list.',
      'field.output': 'Multimodal output',
      'field.output.enabled': 'Enable file and voice output',
      'field.output.fileTypes': 'Allowed file types (comma-separated)',
      'field.output.hint': 'Local files the assistant delivers with present, or local images shown with Markdown image syntax in its reply, are sent to Feishu only when their extension is in the allowlist: png / jpg / jpeg / gif / webp / bmp / ico / tiff as image messages, opus / ogg as audio messages, mp4 / mov / m4v / webm as video messages when ffmpeg can create a cover (otherwise as files), and everything else as a file. Feishu limits: images 10MB, files 30MB. Leave empty to send no files.',
      'field.output.tts.enabled': 'Also send TTS voice (MiniMax)',
      'field.output.tts.voiceId': 'TTS voice',
      'field.output.tts.voiceCustom': 'Current {v} (custom)',
      'field.output.tts.hint': 'Synthesize the final text reply into speech; pick a voice from the official MiniMax voice list. In Feishu, /tts on|only|off switches the per-chat output mode: text+voice (default), voice-only (no text; falls back to text if synthesis fails), or text only. Requires a MiniMax API key (default credential name MINIMAX_API_KEY). With ffmpeg and libopus available the audio becomes a native voice message; otherwise it is sent as an MP3 file. Off by default; when on, every reply is synthesized.',
      'field.appId': 'App ID',
      'field.appId.placeholder': 'e.g. cli_a1b2c3d4e5f6g7h8',
      'field.appSecret': 'App Secret',
      'field.appSecret.placeholder': 'Enter the App Secret',
      'field.appSecret.keep': 'Configured; leave empty to keep it unchanged',
      'list.title': 'Feishu bot list',
      'list.empty': 'No Feishu bots yet',
      'list.emptyHint': 'Click “New bot” to add the first bot configuration.',
      'confirm.delete': 'Delete this bot? Its stored App Secret will be removed as well.',
      'action.new': 'New bot',
      'action.edit': 'Edit',
      'action.delete': 'Delete',
      'action.toggle.on': 'Enable',
      'action.toggle.off': 'Disable',
      'badge.enabled.on': 'Enabled',
      'badge.enabled.off': 'Disabled',
      'badge.secret.default': 'lark-cli default config',
      'badge.model': 'Model: {v}',
      'badge.reasoning': 'Reasoning: {v}',
      'badge.workspace': 'Workspace: {v}',
      'badge.skills': 'Skills {n}',
      'badge.skills.all': 'Skills: all',
      'badge.tools': 'Tools {n}',
      'badge.tools.all': 'Tools: all',
      'field.name': 'Bot name',
      'field.name.placeholder': 'e.g. On-call assistant',
      'field.secret.clear': 'Clear the stored App Secret (fall back to lark-cli default config)',
      'badge.output': 'Output: {n} types',
      'badge.output.off': 'Output off',
      'badge.output.tts': 'TTS voice',
      'field.skills': 'Available skills',
      'field.skills.hint': 'Leave empty to grant every perceived skill; select items to restrict to those only. Note: the DSH skill registry does not yet support per-session narrowing, so this setting is stored for display and future restriction.',
      'field.credentials.hint': 'App ID and App Secret come from the Feishu Open Platform app; after saving, the plugin uses them for the long connection and replies (the app must enable bot capability and subscribe to im.message.receive_v1). Save with both empty to clear the stored credentials and fall back to lark-cli\u2019s default config. The App Secret is stored only in the local credential store, never in config files.',
      'badge.secret.on': 'App Secret configured',
      'badge.secret.off': 'App Secret not configured',
      'field.prompt': 'System prompt',
      'field.prompt.placeholder': 'System prompt for this bot; empty uses the default',
      'field.model': 'Model',
      'field.model.none': 'Follow the default model',
      'field.reasoningEffort': 'Reasoning effort',
      'field.reasoningEffort.hint': 'Reasoning effort supported by the selected model; new bots default to max.',
      'field.reasoningEffort.noModel': 'Select a model to set reasoning effort',
      'field.reasoningEffort.unsupported': 'This model has no reasoning effort options',
      'field.reasoningEffort.unknownModel': 'The current model is not in the available catalog; showing the saved reasoning effort',
      'field.workspace': 'Bound workspace',
      'field.workspace.none': 'No workspace binding',
      'field.tools': 'Available tools',
      'field.tools.hint': 'Leave empty to grant every perceived tool; select items to restrict to those only. Skills always use every skill DSH can perceive.',
      'select.all': 'All (unrestricted)',
      'select.hint': 'Leave empty to grant every perceived item; select items to restrict to those only.',
      'select.clear': 'Clear selection (restore all)',
      'select.empty': 'No options available',
      'selected.count': '{n} selected (of {total})',
      'action.save': 'Save',
      'action.cancel': 'Cancel',
      'action.back': 'Back',
      'state.loading': 'Loading…',
      'state.saving': 'Saving…',
      'notice.saved': 'Saved. The plugin configuration was updated and reloaded.',
      'error.load': 'Load failed',
      'error.save': 'Save failed',
      'hint.newCommand': 'Send a message to the bot in Feishu to start a conversation; send /new (or /reset) to start a fresh DSH session; after enabling TTS, use /tts on|only|off to switch voice modes.',
    };

    /** 词典取值 + {name} 插值；中文优先，其余语言回退英文。 */
    const makeT = (locale) => (key, params) => {
      const dict = typeof locale === 'string' && locale.toLowerCase().startsWith('zh') ? zh : en;
      const raw = dict[key] ?? en[key] ?? key;
      if (params === undefined) return raw;
      return raw.replace(/\{(\w+)\}/g, (all, name) => (params[name] === undefined ? all : String(params[name])));
    };

    /* ---------- 样式 ---------- */
    const CSS = `
.fbm-page{flex:auto;min-height:0;height:100%;box-sizing:border-box;overflow-y:auto;padding:28px 36px 48px;display:flex;flex-direction:column;gap:16px}
.fbm-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.fbm-head-main{display:flex;flex-direction:column;gap:4px;min-width:0}
.fbm-head-actions{display:flex;align-items:center;gap:8px;flex-shrink:0}
.fbm-title{font-size:20px;font-weight:600;color:var(--dsw-alias-label-primary);margin:0}
.fbm-subtitle{font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);max-width:640px;margin:0}
.fbm-card{display:flex;flex-direction:column;gap:10px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:16px 20px}
.fbm-card-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary);margin:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.fbm-status-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px}
.fbm-status-item{display:flex;flex-direction:column;gap:4px;min-width:0}
.fbm-status-label{font-size:11px;color:var(--dsw-alias-label-secondary)}
.fbm-status-value{font-size:12.5px;color:var(--dsw-alias-label-primary);word-break:break-all}
.fbm-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.fbm-badge{font-size:11px;line-height:1;padding:4px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);white-space:nowrap;max-width:300px;overflow:hidden;text-overflow:ellipsis}
.fbm-badge-ok{color:var(--dsw-alias-state-success-primary)}
.fbm-badge-warn{color:var(--dsw-alias-state-warn-primary)}
.fbm-badge-error{color:var(--dsw-alias-state-error-primary)}
.fbm-notice{border-radius:8px;padding:8px 12px;font-size:12.5px;line-height:1.5;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.fbm-notice-error{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.fbm-notice-ok{color:var(--dsw-alias-state-success-primary)}
.fbm-form{display:flex;flex-direction:column;gap:14px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:20px 22px}
.fbm-form-title{font-size:14.5px;font-weight:600;color:var(--dsw-alias-label-primary);margin:0}
.fbm-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.fbm-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.fbm-field-wide{grid-column:1 / -1}
.fbm-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary)}
.fbm-hint{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.fbm-input,.fbm-select,.fbm-textarea{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:1.5;padding:7px 10px;font-family:inherit}
.fbm-input:focus,.fbm-select:focus,.fbm-textarea:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.fbm-textarea{min-height:88px;resize:vertical}
.fbm-check-row{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--dsw-alias-label-primary);cursor:pointer}
.fbm-check-row input{accent-color:var(--dsw-alias-brand-primary)}
.fbm-button{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 12px;font-size:12.5px;line-height:1.4;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.fbm-button:hover{background:var(--dsw-alias-bg-layer-2)}
.fbm-button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.fbm-button-primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));border-color:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));color:var(--dsw-alias-label-primary-foreground,#fff)}
.fbm-button-primary:hover{background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary)));opacity:1}
.fbm-button[disabled]{opacity:.55;cursor:default;pointer-events:none}
.fbm-form-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.fbm-back{padding:4px 10px;font-size:12px}
.fbm-details{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base)}
.fbm-details>summary{list-style:none;cursor:pointer;padding:7px 10px;font-size:12.5px;color:var(--dsw-alias-label-primary);display:flex;align-items:center;justify-content:space-between;gap:8px}
.fbm-details>summary::-webkit-details-marker{display:none}
.fbm-details[open]>summary{border-bottom:1px solid var(--dsw-alias-border-l1)}
.fbm-options{max-height:220px;overflow-y:auto;padding:6px 8px;display:flex;flex-direction:column;gap:2px}
.fbm-select-clear{align-self:flex-start;padding:2px 8px;font-size:11.5px}
.fbm-option{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border-radius:6px;cursor:pointer}
.fbm-option:hover{background:var(--dsw-alias-bg-layer-2)}
.fbm-option input{margin-top:2px;accent-color:var(--dsw-alias-brand-primary);flex-shrink:0}
.fbm-option-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.fbm-option-name{font-size:12.5px;color:var(--dsw-alias-label-primary);word-break:break-all}
.fbm-option-desc{font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.fbm-loading{color:var(--dsw-alias-label-secondary);font-size:12.5px;padding:24px 0;text-align:center}
.fbm-row{display:flex;align-items:flex-start;gap:12px;padding:12px 4px;border-top:1px solid var(--dsw-alias-border-l1)}
.fbm-row:first-of-type{border-top:none}
.fbm-row-main{display:flex;flex-direction:column;gap:6px;min-width:0;flex:1}
.fbm-row-name{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.fbm-row-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.fbm-row-id{font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.fbm-badges{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.fbm-row-actions{display:flex;gap:6px;flex-shrink:0}
.fbm-button-danger{color:var(--dsw-alias-state-error-primary)}
.fbm-button-danger:hover{border-color:var(--dsw-alias-state-error-primary)}
`

    /* ---------- 侧边栏图标（36×36，纸飞机 + 对话气泡） ---------- */
    function PanelIcon({ size, active }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 36 36',
        fill: 'none',
        'aria-hidden': true,
        style: { display: 'block', opacity: active ? 1 : 0.92 },
      }, [
        h('defs', { key: 'defs' }, [
          h('linearGradient', {
            key: 'grad', id: 'fbm-icon-grad', x1: 5, y1: 5, x2: 31, y2: 31, gradientUnits: 'userSpaceOnUse',
          }, [
            h('stop', { key: 's1', offset: 0, 'stop-color': '#5B9BFF' }),
            h('stop', { key: 's2', offset: 1, 'stop-color': '#2F6BEA' }),
          ]),
        ]),
        h('rect', {
          key: 'bg', x: 5, y: 5, width: 26, height: 26, rx: 8,
          fill: active ? 'var(--dsw-alias-brand-primary)' : 'url(#fbm-icon-grad)',
        }),
        h('path', {
          key: 'bubble',
          d: 'M18 10.6c-5.1 0-9.2 3.2-9.2 7.2 0 2.2 1.2 4.2 3.1 5.5l-1 3.4a.6.6 0 0 0 .8.8l3.9-1.7c1 .3 2 .4 3.1.4 5.1 0 9.3-3.2 9.3-7.3 0-4.1-4.2-8.3-10-8.3Z',
          fill: active ? 'var(--dsw-alias-label-primary-foreground, #fff)' : '#fff',
          opacity: active ? 0.22 : 0.18,
        }),
        h('path', {
          key: 'plane',
          d: 'M11.2 17.5l12.6-5.7a.7.7 0 0 1 .95.92l-4.4 11.9a.7.7 0 0 1-1.25.18l-2.5-3.9-3.9-1.75a.7.7 0 0 1-.5-1.65Z',
          fill: active ? 'var(--dsw-alias-label-primary-foreground, #fff)' : '#fff',
        }),
        h('path', {
          key: 'crease',
          d: 'M16.6 19.8l7-8.1',
          stroke: active ? 'var(--dsw-alias-brand-primary)' : '#2F6BEA',
          'stroke-width': 1.1, 'stroke-linecap': 'round', fill: 'none', opacity: 0.7,
        }),
      ]);
    }

    /* ---------- 基础控件：多选下拉 ---------- */
    function MultiSelect({ label, options, value, onChange, t }) {
      const selected = Array.isArray(value) ? value : [];
      const toggle = (val) => {
        const next = selected.includes(val) ? selected.filter((item) => item !== val) : [...selected, val];
        onChange(next);
      };
      return h('div', { className: 'fbm-field' }, [
        h('span', { className: 'fbm-label', key: 'label' }, label),
        h('details', { className: 'fbm-details', key: 'details' }, [
          h('summary', { key: 'summary' }, [
            h('span', {
              key: 'text',
              style: selected.length === 0 ? { color: 'var(--dsw-alias-label-secondary)' } : undefined,
            }, selected.length === 0
              ? (options.length === 0 ? t('select.empty') : t('select.all'))
              : t('selected.count', { n: selected.length, total: options.length })),
            h('span', { key: 'count', className: 'fbm-hint' }, `${selected.length}/${options.length}`),
          ]),
          h('div', { className: 'fbm-options', key: 'options' }, [
            selected.length > 0
              ? h('button', {
                  key: 'clear',
                  type: 'button',
                  className: 'fbm-button fbm-select-clear',
                  onClick: () => onChange([]),
                }, t('select.clear'))
              : null,
            options.length === 0
              ? h('div', { className: 'fbm-hint', key: 'empty', style: { padding: '4px 8px' } }, t('select.empty'))
              : options.map((option) => h('label', { className: 'fbm-option', key: option.value }, [
                  h('input', {
                    type: 'checkbox',
                    checked: selected.includes(option.value),
                    onChange: () => toggle(option.value),
                  }),
                  h('span', { className: 'fbm-option-text' }, [
                    h('span', { className: 'fbm-option-name' }, option.name ?? option.value),
                    option.description ? h('span', { className: 'fbm-option-desc', title: option.description }, option.description) : null,
                  ]),
                ])),
          ]),
          h('div', { className: 'fbm-hint', key: 'hint', style: { padding: '0 10px 7px' } }, t('select.hint')),
        ]),
      ]);
    }

    /* ---------- 模型与推理级别辅助 ---------- */
    function modelInfoOf(catalog, modelValue) {
      if (!modelValue) return null;
      const list = Array.isArray(catalog?.models) ? catalog.models : [];
      return list.find((item) => item && item.value === modelValue) ?? null;
    }

    function reasoningEffortsOf(info) {
      return Array.isArray(info?.reasoningEfforts)
        ? info.reasoningEfforts.filter((item) => item && item.id)
        : [];
    }

    /** 解析推理级别：优先保留当前值；不支持时回退 max，再回退模型默认 / 首档。 */
    function resolveReasoningEffort(info, wanted) {
      const efforts = reasoningEffortsOf(info);
      if (efforts.length === 0) return '';
      const ids = efforts.map((item) => item.id);
      const preferred = typeof wanted === 'string' ? wanted.trim() : '';
      if (preferred !== '' && ids.includes(preferred)) return preferred;
      if (ids.includes(DEFAULT_REASONING_EFFORT)) return DEFAULT_REASONING_EFFORT;
      const fallback = typeof info?.defaultEffort === 'string' ? info.defaultEffort : '';
      if (fallback !== '' && ids.includes(fallback)) return fallback;
      return ids[0];
    }

    /** 新 Bot 的默认模型：优先 minimax-cn / DeepSeek-Flash，其次目录默认模型。 */
    function defaultBotModelOf(catalog) {
      const list = Array.isArray(catalog?.models) ? catalog.models : [];
      if (list.some((item) => item && item.value === DEFAULT_BOT_MODEL)) return DEFAULT_BOT_MODEL;
      const fallback = catalog?.defaultModel;
      if (fallback && typeof fallback.provider === 'string' && typeof fallback.model === 'string') {
        const value = `${fallback.provider}/${fallback.model}`;
        if (list.some((item) => item && item.value === value)) return value;
      }
      return '';
    }

    /* ---------- 草稿转换 ---------- */
    function botToDraft(bot, catalog) {
      const output = bot?.output && typeof bot.output === 'object' ? bot.output : {};
      const tts = output.tts && typeof output.tts === 'object' ? output.tts : {};
      const model = bot?.model && typeof bot.model === 'object' && bot.model.model
        ? `${bot.model.provider ?? ''}/${bot.model.model}`
        : '';
      const storedEffort = bot?.model && typeof bot.model === 'object' && typeof bot.model.reasoningEffort === 'string'
        ? bot.model.reasoningEffort.trim()
        : '';
      const modelInfo = modelInfoOf(catalog, model);
      const reasoningEffort = model === ''
        ? ''
        : (modelInfo === null
            ? (storedEffort || DEFAULT_REASONING_EFFORT)
            : resolveReasoningEffort(modelInfo, storedEffort || DEFAULT_REASONING_EFFORT));
      const group = bot?.group && typeof bot.group === 'object' ? bot.group : {};
      return {
        id: bot?.id,
        name: bot?.name ?? '',
        enabled: bot?.enabled !== false,
        appId: bot?.appId ?? '',
        appSecret: '',
        hasAppSecret: bot?.hasAppSecret === true,
        clearSecret: false,
        prompt: bot?.prompt ?? '',
        replyMode: bot?.replyMode === 'stream' ? 'stream' : 'text',
        groupTrigger: group.trigger === 'all' || group.trigger === 'off' ? group.trigger : 'mention',
        groupDiscussion: group.discussion === 'participant' || group.discussion === 'host' ? group.discussion : 'off',
        model,
        reasoningEffort,
        workspace: bot?.workspace ?? '',
        skills: Array.isArray(bot?.skills) ? bot.skills : [],
        tools: Array.isArray(bot?.tools) ? bot.tools : [],
        output: {
          enabled: output.enabled !== false,
          fileTypes: Array.isArray(output.fileTypes) ? output.fileTypes.join(', ') : DEFAULT_OUTPUT_FILE_TYPES,
          ttsEnabled: tts.enabled === true,
          ttsVoiceId: typeof tts.voiceId === 'string' && tts.voiceId !== '' ? tts.voiceId : DEFAULT_TTS_VOICE,
        },
      };
    }

    function newDraft(catalog) {
      const model = defaultBotModelOf(catalog);
      return {
        ...botToDraft({ name: '', enabled: true, appId: '' }, catalog),
        model,
        reasoningEffort: model === '' ? '' : resolveReasoningEffort(modelInfoOf(catalog, model), DEFAULT_REASONING_EFFORT),
      };
    }

    function draftToPayload(draft) {
      const slash = draft.model.indexOf('/');
      const output = draft.output ?? {};
      const payload = {
        id: draft.id,
        name: String(draft.name ?? '').trim() || '飞书 Bot',
        enabled: draft.enabled !== false,
        prompt: draft.prompt,
        replyMode: draft.replyMode === 'stream' ? 'stream' : 'text',
        group: {
          trigger: draft.groupTrigger === 'all' || draft.groupTrigger === 'off' ? draft.groupTrigger : 'mention',
          discussion: draft.groupDiscussion === 'participant' || draft.groupDiscussion === 'host' ? draft.groupDiscussion : 'off',
        },
        model: draft.model
          ? {
              provider: draft.model.slice(0, slash),
              model: draft.model.slice(slash + 1),
              reasoningEffort: typeof draft.reasoningEffort === 'string' ? draft.reasoningEffort.trim() : '',
            }
          : null,
        workspace: draft.workspace,
        skills: draft.skills,
        tools: draft.tools,
        appId: (draft.appId ?? '').trim(),
        output: {
          enabled: output.enabled !== false,
          fileTypes: String(output.fileTypes ?? '')
            .split(/[,，\s]+/)
            .map((item) => item.trim().toLowerCase().replace(/^\.+/, ''))
            .filter((item) => item !== ''),
          tts: {
            enabled: output.ttsEnabled === true,
            voiceId: String(output.ttsVoiceId ?? '').trim(),
          },
        },
      };
      const appSecret = (draft.appSecret ?? '').trim();
      if (appSecret !== '') payload.appSecret = appSecret;
      if (draft.clearSecret === true) payload.clearSecret = true;
      return payload;
    }

    /* ---------- 状态卡片 ---------- */
    function runtimeBadgeClass(state) {
      if (state === 'connected') return ' fbm-badge-ok';
      if (state === 'error') return ' fbm-badge-error';
      if (state === 'starting' || state === 'reconnecting') return ' fbm-badge-warn';
      return '';
    }

    function StatusCard({ larkCli, bots, t }) {
      const list = Array.isArray(bots) ? bots : [];
      const enabled = list.filter((bot) => bot.enabled !== false);
      const connected = enabled.filter((bot) => bot.runtime?.state === 'connected').length;
      const cliMissing = larkCli?.available === false;
      let summaryBadge;
      if (cliMissing) {
        summaryBadge = h('span', { className: 'fbm-badge fbm-badge-error', key: 'summary', title: t('status.cliMissing') }, t('status.cliMissing'));
      } else if (enabled.length === 0) {
        summaryBadge = h('span', { className: 'fbm-badge', key: 'summary' }, t('status.summary.noneEnabled'));
      } else {
        const allConnected = connected === enabled.length;
        const noneConnected = connected === 0;
        summaryBadge = h('span', {
          className: `fbm-badge${allConnected ? ' fbm-badge-ok' : noneConnected ? ' fbm-badge-error' : ' fbm-badge-warn'}`,
          key: 'summary',
        }, t('status.summary.connected', { c: connected, n: enabled.length }));
      }
      const chips = list.map((bot) => {
        const state = bot.runtime?.state ?? 'stopped';
        return h('span', {
          className: `fbm-badge${runtimeBadgeClass(state)}`,
          key: bot.id,
          title: bot.runtime?.error ? `${state}: ${bot.runtime.error}` : undefined,
        }, `${bot.name} · ${t(`runtime.${state}`)}`);
      });
      return h('div', { className: 'fbm-card' }, [
        h('h3', { className: 'fbm-card-title', key: 'title' }, [
          h('span', { key: 'text' }, t('status.title')),
          summaryBadge,
        ]),
        chips.length > 0 ? h('div', { className: 'fbm-badges', key: 'bots' }, chips) : null,
        cliMissing ? h('div', { className: 'fbm-hint', key: 'cli' }, t('status.cliMissing')) : null,
        h('div', { className: 'fbm-hint', key: 'hint' }, t('status.hint')),
      ]);
    }

    /* ---------- 主页面（由 apply 注入 locale 服务） ---------- */
    /** 带容错的 JSON fetch：保存会触发插件重启，路由短暂消失时 fallback 会返回 HTML，
     *  此处检查 content-type 并按 400ms 间隔重试，覆盖重启窗口。 */
    async function fetchJson(path, init, tries = 10) {
      for (let attempt = 0; ; attempt++) {
        const response = await fetch(path, init);
        const type = response.headers.get('content-type') ?? '';
        if (type.includes('application/json')) {
          const data = await response.json();
          if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`);
          return data;
        }
        if (attempt >= tries - 1) throw new Error(`HTTP ${response.status} (${type || 'no content-type'})`);
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }

    /* ---------- Bot 行与编辑表单 ---------- */
    function BotRow({ bot, onEdit, onDelete, onToggle, t }) {
      const modelName = bot.model && bot.model.model
        ? `${bot.model.provider ? `${bot.model.provider} / ` : ''}${bot.model.model}`
        : null;
      const modelEffort = bot.model && bot.model.model && typeof bot.model.reasoningEffort === 'string' && bot.model.reasoningEffort !== ''
        ? bot.model.reasoningEffort
        : null;
      const runtimeState = bot.runtime?.state ?? 'stopped';
      const runtimeClass = runtimeBadgeClass(runtimeState);
      const runtimeTitle = bot.runtime?.error ? `${runtimeState}: ${bot.runtime.error}` : runtimeState;
      const output = bot.output && typeof bot.output === 'object' ? bot.output : {};
      const outputTypes = Array.isArray(output.fileTypes) ? output.fileTypes : [];
      const ttsEnabled = output.tts?.enabled === true;
      const usingDefault = bot.appId === '';
      const credentialText = usingDefault ? t('badge.secret.default') : (bot.hasAppSecret ? t('badge.secret.on') : t('badge.secret.off'));
      return h('div', { className: 'fbm-row', key: bot.id }, [
        h('div', { className: 'fbm-row-main' }, [
          h('div', { className: 'fbm-row-name' }, [
            h('span', { className: 'fbm-row-title', key: 'n' }, bot.name),
            h('span', { className: 'fbm-row-id fbm-mono', key: 'a' }, bot.appId || t('badge.secret.default')),
            h('span', { className: `fbm-badge${runtimeClass}`, key: 'rt', title: runtimeTitle }, t(`runtime.${runtimeState}`)),
            h('span', { className: `fbm-badge${bot.enabled !== false ? ' fbm-badge-ok' : ''}`, key: 'e' },
              bot.enabled !== false ? t('badge.enabled.on') : t('badge.enabled.off')),
            h('span', {
              className: `fbm-badge${usingDefault || bot.hasAppSecret ? ' fbm-badge-ok' : ' fbm-badge-warn'}`,
              key: 's',
              title: usingDefault ? t('status.credential.default') : undefined,
            }, credentialText),
          ]),
          h('div', { className: 'fbm-badges' }, [
            modelName ? h('span', { className: 'fbm-badge', key: 'm' }, t('badge.model', { v: modelName })) : null,
            modelEffort ? h('span', { className: 'fbm-badge', key: 'me' }, t('badge.reasoning', { v: modelEffort })) : null,
            bot.workspace ? h('span', { className: 'fbm-badge', key: 'w' }, t('badge.workspace', { v: bot.workspace })) : null,
            (bot.skills?.length ?? 0) > 0
              ? h('span', { className: 'fbm-badge', key: 'sk' }, t('badge.skills', { n: bot.skills.length }))
              : h('span', { className: 'fbm-badge', key: 'sk' }, t('badge.skills.all')),
            (bot.tools?.length ?? 0) > 0
              ? h('span', { className: 'fbm-badge', key: 't' }, t('badge.tools', { n: bot.tools.length }))
              : h('span', { className: 'fbm-badge', key: 't' }, t('badge.tools.all')),
            output.enabled !== false
              ? h('span', { className: 'fbm-badge', key: 'o', title: outputTypes.join(', ') }, t('badge.output', { n: outputTypes.length }))
              : h('span', { className: 'fbm-badge', key: 'o' }, t('badge.output.off')),
            output.enabled !== false && ttsEnabled ? h('span', { className: 'fbm-badge', key: 'tts' }, t('badge.output.tts')) : null,
          ]),
        ]),
        h('div', { className: 'fbm-row-actions' }, [
          h('button', { className: 'fbm-button', type: 'button', onClick: onEdit, key: 'edit' }, t('action.edit')),
          h('button', { className: 'fbm-button', type: 'button', onClick: onToggle, key: 'toggle' },
            bot.enabled !== false ? t('action.toggle.off') : t('action.toggle.on')),
          h('button', { className: 'fbm-button fbm-button-danger', type: 'button', onClick: onDelete, key: 'del' }, t('action.delete')),
        ]),
      ]);
    }

    function BotForm({ draft, setDraft, catalog, saving, onSave, onCancel, t }) {
      const set = (patch) => setDraft((current) => ({ ...current, ...patch }));
      const modelGroups = useMemo(() => {
        const map = new Map();
        for (const model of catalog.models) {
          const providerName = model.providerName || model.provider;
          const group = map.get(providerName) ?? { options: [] };
          group.options.push({ value: model.value, label: model.name, description: model.description });
          map.set(providerName, group);
        }
        return [...map.entries()];
      }, [catalog.models]);
      const selectedModelInfo = useMemo(() => modelInfoOf(catalog, draft.model), [catalog.models, draft.model]);
      const effortOptions = useMemo(() => reasoningEffortsOf(selectedModelInfo), [selectedModelInfo]);
      const modelChosen = typeof draft.model === 'string' && draft.model !== '';
      const effortValue = typeof draft.reasoningEffort === 'string' ? draft.reasoningEffort : '';
      const hasCustomEffort = effortValue !== '' && !effortOptions.some((item) => item.id === effortValue);
      const reasoningOptions = effortOptions.length > 0
        ? [
            ...(hasCustomEffort ? [{ id: effortValue, name: effortValue }] : []),
            ...effortOptions,
          ]
        : (effortValue !== ''
            ? [{ id: effortValue, name: effortValue }]
            : [{ id: '', name: t('field.reasoningEffort.unsupported') }]);
      const reasoningDisabled = !modelChosen
        || (selectedModelInfo !== null && effortOptions.length === 0)
        || (selectedModelInfo === null && effortValue === '');
      const reasoningHint = !modelChosen
        ? t('field.reasoningEffort.noModel')
        : selectedModelInfo === null
          ? t('field.reasoningEffort.unknownModel')
          : effortOptions.length === 0
            ? t('field.reasoningEffort.unsupported')
            : t('field.reasoningEffort.hint');

      return h('form', {
        className: 'fbm-form',
        onSubmit: (event) => { event.preventDefault(); onSave(); },
      }, [
        h('h3', { className: 'fbm-form-title', key: 'title' }, draft.id ? t('page.title') : t('action.new')),
        h('div', { className: 'fbm-grid', key: 'grid' }, [
          h('div', { className: 'fbm-field', key: 'f-name' }, [
            h('span', { className: 'fbm-label' }, t('field.name')),
            h('input', {
              className: 'fbm-input',
              type: 'text',
              value: draft.name ?? '',
              placeholder: t('field.name.placeholder'),
              onChange: (e) => set({ name: e.target.value }),
            }),
          ]),
          h('div', { className: 'fbm-field', key: 'f-enabled' }, [
            h('span', { className: 'fbm-label' }, t('field.enabled')),
            h('label', { className: 'fbm-check-row' }, [
              h('input', {
                type: 'checkbox',
                role: 'switch',
                checked: draft.enabled !== false,
                'aria-checked': draft.enabled !== false,
                onChange: (e) => set({ enabled: e.target.checked }),
              }),
              t('field.enabled'),
            ]),
            h('span', { className: 'fbm-hint' }, t('field.enabled.hint')),
          ]),
          h('div', { className: 'fbm-field', key: 'f-appId' }, [
            h('span', { className: 'fbm-label' }, t('field.appId')),
            h('input', {
              className: 'fbm-input',
              type: 'text',
              value: draft.appId ?? '',
              placeholder: t('field.appId.placeholder'),
              autoComplete: 'off',
              spellCheck: false,
              onChange: (e) => set({ appId: e.target.value }),
            }),
          ]),
          h('div', { className: 'fbm-field', key: 'f-appSecret' }, [
            h('span', { className: 'fbm-label' }, `${t('field.appSecret')} · ${draft.hasAppSecret ? t('badge.secret.on') : t('badge.secret.off')}`),
            h('input', {
              className: 'fbm-input',
              type: 'password',
              value: draft.appSecret ?? '',
              placeholder: draft.hasAppSecret ? t('field.appSecret.keep') : t('field.appSecret.placeholder'),
              autoComplete: 'new-password',
              onChange: (e) => set({ appSecret: e.target.value }),
            }),
            draft.hasAppSecret
              ? h('label', { className: 'fbm-check-row' }, [
                  h('input', { type: 'checkbox', checked: draft.clearSecret === true, onChange: (e) => set({ clearSecret: e.target.checked }) }),
                  t('field.secret.clear'),
                ])
              : null,
          ]),
          h('div', { className: 'fbm-hint fbm-field-wide', key: 'f-credential-hint' }, t('field.credentials.hint')),
          h('div', { className: 'fbm-field fbm-field-wide', key: 'f-prompt' }, [
            h('span', { className: 'fbm-label' }, t('field.prompt')),
            h('textarea', {
              className: 'fbm-textarea',
              value: draft.prompt,
              placeholder: t('field.prompt.placeholder'),
              onChange: (e) => set({ prompt: e.target.value }),
            }),
          ]),
          h('div', { className: 'fbm-field', key: 'f-replyMode' }, [
            h('span', { className: 'fbm-label' }, t('field.replyMode')),
            h('select', { className: 'fbm-select', value: draft.replyMode, onChange: (e) => set({ replyMode: e.target.value }) }, [
              h('option', { key: 'text', value: 'text' }, t('field.replyMode.text')),
              h('option', { key: 'stream', value: 'stream' }, t('field.replyMode.stream')),
            ]),
            h('span', { className: 'fbm-hint' }, t('field.replyMode.hint')),
          ]),
          h('div', { className: 'fbm-field', key: 'f-group-trigger' }, [
            h('span', { className: 'fbm-label' }, t('field.group.trigger')),
            h('select', { className: 'fbm-select', value: draft.groupTrigger ?? 'mention', onChange: (e) => set({ groupTrigger: e.target.value }) }, [
              h('option', { key: 'mention', value: 'mention' }, t('field.group.trigger.mention')),
              h('option', { key: 'all', value: 'all' }, t('field.group.trigger.all')),
              h('option', { key: 'off', value: 'off' }, t('field.group.trigger.off')),
            ]),
            h('span', { className: 'fbm-hint' }, t('field.group.trigger.hint')),
          ]),
          h('div', { className: 'fbm-field', key: 'f-group-discussion' }, [
            h('span', { className: 'fbm-label' }, t('field.group.discussion')),
            h('select', { className: 'fbm-select', value: draft.groupDiscussion ?? 'off', onChange: (e) => set({ groupDiscussion: e.target.value }) }, [
              h('option', { key: 'off', value: 'off' }, t('field.group.discussion.off')),
              h('option', { key: 'participant', value: 'participant' }, t('field.group.discussion.participant')),
              h('option', { key: 'host', value: 'host' }, t('field.group.discussion.host')),
            ]),
            h('span', { className: 'fbm-hint' }, t('field.group.discussion.hint')),
          ]),
          h('div', { className: 'fbm-field fbm-field-wide', key: 'f-output' }, [
            h('span', { className: 'fbm-label', key: 'label' }, t('field.output')),
            h('label', { className: 'fbm-check-row', key: 'enabled' }, [
              h('input', {
                type: 'checkbox',
                checked: draft.output?.enabled !== false,
                onChange: (e) => set({ output: { ...draft.output, enabled: e.target.checked } }),
              }),
              t('field.output.enabled'),
            ]),
            h('span', { className: 'fbm-label', key: 'filetypes-label' }, t('field.output.fileTypes')),
            h('input', {
              className: 'fbm-input',
              key: 'filetypes',
              value: draft.output?.fileTypes ?? '',
              placeholder: DEFAULT_OUTPUT_FILE_TYPES,
              onChange: (e) => set({ output: { ...draft.output, fileTypes: e.target.value } }),
            }),
            h('span', { className: 'fbm-hint', key: 'hint' }, t('field.output.hint')),
            h('label', { className: 'fbm-check-row', key: 'tts-enabled' }, [
              h('input', {
                type: 'checkbox',
                checked: draft.output?.ttsEnabled === true,
                onChange: (e) => set({ output: { ...draft.output, ttsEnabled: e.target.checked } }),
              }),
              t('field.output.tts.enabled'),
            ]),
            h('span', { className: 'fbm-label', key: 'tts-voice-label' }, t('field.output.tts.voiceId')),
            h('select', {
              className: 'fbm-select',
              key: 'tts-voice',
              value: draft.output?.ttsVoiceId ?? '',
              onChange: (e) => set({ output: { ...draft.output, ttsVoiceId: e.target.value } }),
            }, buildVoiceOptions(draft.output?.ttsVoiceId ?? '', t)),
            h('span', { className: 'fbm-hint', key: 'tts-hint' }, t('field.output.tts.hint')),
          ]),
          h('div', { className: 'fbm-field', key: 'f-model' }, [
            h('span', { className: 'fbm-label' }, t('field.model')),
            h('select', {
              className: 'fbm-select',
              value: draft.model,
              onChange: (e) => {
                const value = e.target.value;
                if (value === '') {
                  set({ model: '', reasoningEffort: '' });
                  return;
                }
                set({
                  model: value,
                  reasoningEffort: resolveReasoningEffort(modelInfoOf(catalog, value), draft.reasoningEffort || DEFAULT_REASONING_EFFORT),
                });
              },
            }, [
              h('option', { key: 'none', value: '' }, t('field.model.none')),
              ...modelGroups.map(([providerName, group]) => h('optgroup', { key: providerName, label: providerName },
                group.options.map((option) => h('option', { key: option.value, value: option.value }, option.label)))),
            ]),
          ]),
          h('div', { className: 'fbm-field', key: 'f-reasoningEffort' }, [
            h('span', { className: 'fbm-label' }, t('field.reasoningEffort')),
            h('select', {
              className: 'fbm-select',
              value: effortValue,
              disabled: reasoningDisabled,
              onChange: (e) => set({ reasoningEffort: e.target.value }),
            }, reasoningOptions.map((option) => h('option', { key: option.id || 'none', value: option.id }, option.name || option.id))),
            h('span', { className: 'fbm-hint' }, reasoningHint),
          ]),
          h('div', { className: 'fbm-field', key: 'f-workspace' }, [
            h('span', { className: 'fbm-label' }, t('field.workspace')),
            h('select', { className: 'fbm-select', value: draft.workspace, onChange: (e) => set({ workspace: e.target.value }) }, [
              h('option', { key: 'none', value: '' }, t('field.workspace.none')),
              ...catalog.workspaces.map((workspace) => h('option', { key: workspace.value, value: workspace.value }, workspace.name)),
            ]),
          ]),
          h(MultiSelect, {
            key: 'f-skills',
            label: t('field.skills'),
            options: catalog.skills,
            value: draft.skills,
            onChange: (v) => set({ skills: v }),
            t,
          }),
          h(MultiSelect, {
            key: 'f-tools',
            label: t('field.tools'),
            options: catalog.tools,
            value: draft.tools,
            onChange: (v) => set({ tools: v }),
            t,
          }),
        ]),
        h('div', { className: 'fbm-hint', key: 'skills-hint' }, t('field.skills.hint')),
        h('div', { className: 'fbm-hint', key: 'hint' }, t('field.tools.hint')),
        h('div', { className: 'fbm-hint', key: 'new-hint' }, t('hint.newCommand')),
        h('div', { className: 'fbm-form-actions', key: 'actions' }, [
          h('button', {
            className: 'fbm-button fbm-button-primary',
            type: 'submit',
            disabled: saving,
            key: 'save',
          }, saving ? t('state.saving') : t('action.save')),
          h('button', { className: 'fbm-button', type: 'button', onClick: onCancel, key: 'cancel' }, t('action.cancel')),
        ]),
      ]);
    }

    /* ---------- 主页面（由 apply 注入 locale 服务） ---------- */
    /** 带容错的 JSON fetch：保存会触发插件重启，路由短暂消失时 fallback 会返回 HTML，
     *  此处检查 content-type 并按 400ms 间隔重试，覆盖重启窗口。 */
    async function fetchJson(path, init, tries = 10) {
      for (let attempt = 0; ; attempt++) {
        const response = await fetch(path, init);
        const type = response.headers.get('content-type') ?? '';
        if (type.includes('application/json')) {
          const data = await response.json();
          if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`);
          return data;
        }
        if (attempt >= tries - 1) throw new Error(`HTTP ${response.status} (${type || 'no content-type'})`);
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }

    function BotConfigPage({ localeService, goBack }) {
      const [locale, setLocale] = useState(() => (localeService ? String(localeService.getLocale().active) : 'en'));
      useEffect(() => {
        if (localeService === undefined) return undefined;
        return localeService.subscribe(() => setLocale(String(localeService.getLocale().active)));
      }, [localeService]);
      const t = useMemo(() => makeT(locale), [locale]);

      const [bots, setBots] = useState(null);
      const [catalog, setCatalog] = useState({ models: [], skills: [], tools: [], workspaces: [], defaultModel: null });
      const [status, setStatus] = useState({ larkCli: null });
      const [loading, setLoading] = useState(true);
      const [saving, setSaving] = useState(false);
      const [notice, setNotice] = useState(null);
      /** 编辑中的 Bot 草稿；null = 列表态。 */
      const [editing, setEditing] = useState(null);
      const editingRef = useRef(false);
      useEffect(() => { editingRef.current = editing !== null; }, [editing]);

      const applyConfig = useCallback((configRes) => {
        setBots(Array.isArray(configRes?.bots) ? configRes.bots : []);
        setStatus({ larkCli: configRes?.larkCli ?? null });
      }, []);

      const load = useCallback(async () => {
        setLoading(true);
        try {
          const [configRes, catalogRes] = await Promise.all([
            fetchJson(`${API}/config`),
            fetchJson(`${API}/catalog`),
          ]);
          applyConfig(configRes);
          setCatalog({
            models: Array.isArray(catalogRes?.models) ? catalogRes.models : [],
            skills: Array.isArray(catalogRes?.skills) ? catalogRes.skills : [],
            tools: Array.isArray(catalogRes?.tools) ? catalogRes.tools : [],
            workspaces: Array.isArray(catalogRes?.workspaces) ? catalogRes.workspaces : [],
            defaultModel: catalogRes?.defaultModel ?? null,
          });
        } catch (error) {
          setNotice({ ok: false, message: `${t('error.load')}: ${error instanceof Error ? error.message : String(error)}` });
        } finally {
          setLoading(false);
        }
      }, [t]);

      // 初次加载；列表态时每 5 秒轮询运行状态（编辑态暂停，避免覆盖正在编辑的表单）。
      useEffect(() => { load(); }, []);
      useEffect(() => {
        if (editing !== null) return undefined;
        const timer = setInterval(async () => {
          try {
            applyConfig(await fetchJson(`${API}/config`, undefined, 1));
          } catch {
            // 轮询失败忽略，下一轮再试
          }
        }, STATUS_POLL_MS);
        return () => clearInterval(timer);
      }, [editing, applyConfig]);

      const save = useCallback(async () => {
        if (saving || editing === null) return;
        setSaving(true);
        setNotice(null);
        try {
          await fetchJson(`${API}/bots`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(draftToPayload(editing)),
          });
          setEditing(null);
          setNotice({ ok: true, message: t('notice.saved') });
          await load();
        } catch (error) {
          setNotice({ ok: false, message: `${t('error.save')}: ${error instanceof Error ? error.message : String(error)}` });
        } finally {
          setSaving(false);
        }
      }, [editing, saving, t, load]);

      const remove = useCallback(async (bot) => {
        if (!window.confirm(t('confirm.delete'))) return;
        setNotice(null);
        try {
          await fetchJson(`${API}/bots/delete`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: bot.id }),
          });
          setNotice({ ok: true, message: t('notice.saved') });
          await load();
        } catch (error) {
          setNotice({ ok: false, message: `${t('error.save')}: ${error instanceof Error ? error.message : String(error)}` });
        }
      }, [t, load]);

      const toggle = useCallback(async (bot) => {
        setNotice(null);
        try {
          await fetchJson(`${API}/bots/toggle`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: bot.id, enabled: !(bot.enabled !== false) }),
          });
          await load();
        } catch (error) {
          setNotice({ ok: false, message: `${t('error.save')}: ${error instanceof Error ? error.message : String(error)}` });
        }
      }, [t, load]);

      return h(React.Fragment, null, [
        h('style', { key: 'fbm-css' }, CSS),
        h('div', { className: 'fbm-page', key: 'page' }, [
          h('div', { className: 'fbm-head', key: 'head' }, [
            h('div', { className: 'fbm-head-main', key: 'main' }, [
              h('h2', { className: 'fbm-title' }, t('page.title')),
              h('p', { className: 'fbm-subtitle' }, t('page.subtitle')),
            ]),
            editing !== null || goBack
              ? h('div', { className: 'fbm-head-actions', key: 'actions' }, [
                  editing !== null
                    ? h('button', {
                        className: 'fbm-button fbm-back',
                        type: 'button',
                        onClick: () => setEditing(null),
                        key: 'back-list',
                      }, `← ${t('action.back')}`)
                    : h('button', {
                        className: 'fbm-button fbm-back',
                        type: 'button',
                        onClick: goBack,
                        key: 'back',
                      }, `← ${t('action.back')}`),
                ])
              : null,
          ]),
          notice
            ? h('div', { className: `fbm-notice ${notice.ok ? 'fbm-notice-ok' : 'fbm-notice-error'}`, key: 'notice' }, notice.message)
            : null,
          h(StatusCard, { key: 'status', larkCli: status.larkCli, bots, t }),
          loading && bots === null
            ? h('div', { className: 'fbm-loading', key: 'loading' }, t('state.loading'))
            : editing !== null
              ? h(BotForm, {
                  key: 'form',
                  draft: editing,
                  setDraft: setEditing,
                  catalog,
                  saving,
                  onSave: save,
                  onCancel: () => setEditing(null),
                  t,
                })
              : h('div', { className: 'fbm-card', key: 'list' }, [
                  h('h3', { className: 'fbm-card-title', key: 'title' }, [
                    h('span', { key: 'text' }, t('list.title')),
                    h('span', { key: 'spacer', style: { flex: 1 } }),
                    h('button', {
                      className: 'fbm-button fbm-button-primary',
                      type: 'button',
                      onClick: () => setEditing(newDraft(catalog)),
                      key: 'new',
                    }, t('action.new')),
                  ]),
                  (bots ?? []).length === 0
                    ? h('div', { key: 'empty' }, [
                        h('div', { className: 'fbm-loading' }, t('list.empty')),
                        h('div', { className: 'fbm-hint', style: { textAlign: 'center' } }, t('list.emptyHint')),
                      ])
                    : h('div', { key: 'rows' }, (bots ?? []).map((bot) => h(BotRow, {
                        key: bot.id,
                        bot,
                        onEdit: () => setEditing(botToDraft(bot, catalog)),
                        onDelete: () => remove(bot),
                        onToggle: () => toggle(bot),
                        t,
                      }))),
                  h('div', { className: 'fbm-hint', key: 'hint' }, t('hint.newCommand')),
                ]),
        ]),
      ]);
    }

    /** 快捷返回：DSH 布局服务的 selectPanel(null) 即「回到会话视图」；服务不存在时返回 undefined（按钮隐藏）。 */
    function makeGoBack(ctx) {
      const layout = ctx.get('layout');
      if (!layout || typeof layout.selectPanel !== 'function') return undefined;
      return () => layout.selectPanel(null);
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.locale.register(NS, { zh, en });
        const t = ctx.locale.bind(NS);
        const localeService = ctx.get('locale');
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 31, locale: NS, label: () => t('panel.label'),
        }, PanelIcon));
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL_ID, locale: NS,
        }, () => BotConfigPage({ localeService, goBack: makeGoBack(ctx) })));
      },
    };
  },
});
