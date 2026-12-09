import { useState, useEffect, useRef } from 'react';
import {
  collection, addDoc, serverTimestamp, onSnapshot, query, orderBy,
  doc, updateDoc, deleteDoc, arrayUnion,
} from 'firebase/firestore';
import {
  signInWithPopup, signOut, onAuthStateChanged, GoogleAuthProvider, type User,
} from 'firebase/auth';
import { db, auth, provider } from './firebase';

const GEMINI_API_KEY = (import.meta.env.VITE_GEMINI_API_KEY || '').replace(/['"`\s]/g, '').trim();
const GDOCS_TOKEN_STORAGE_KEY = 'one_on_one_gdocs_token';
const GDOCS_TOKEN_EXPIRY_KEY = 'one_on_one_gdocs_token_exp';

type RiskLevel = '通常' | '要注意' | '高リスク';
type ActionStatus = '未着手' | '対応中' | '完了';
type ActionPriority = '通常' | '急ぎ';
type MemberRole = '部員' | '部長';
type ActionOwner = '部長' | '部員';
type RecordingState = 'idle' | 'recording' | 'muted';

interface FirestoreTimestamp { toDate?: () => Date; }

interface Member {
  id: string;
  name: string;
  email: string;
  department: string;
  role: MemberRole;
  managerEmail?: string;
}

interface AISummaryResult {
  overview: string;
  issues: string;
  background: string;
  direction: string;
  managerActions: string[];
  memberActions: string[];
  nextActions?: string[];
  riskLevel: RiskLevel;
}

interface OneOnOneLog {
  id: string;
  meetingDate: string;
  memberName: string;
  memberEmail: string;
  department: string;
  managerName: string;
  managerEmail: string;
  rawMemo: string;
  privateMemo?: string;
  transcript: string;
  docUrl?: string;
  aiSummary: AISummaryResult;
  createdAt?: FirestoreTimestamp | null;
}

interface ActionHistoryItem {
  id: string;
  type: 'comment' | 'status' | 'priority';
  text: string;
  actorName: string;
  createdAtLabel: string;
}

interface ActionItem {
  id: string;
  logId?: string;
  meetingDate?: string;
  title: string;
  detail: string;
  status: ActionStatus;
  priority: ActionPriority;
  owner: ActionOwner | '両方';
  memberName: string;
  memberEmail: string;
  department: string;
  managerName: string;
  managerEmail: string;
  history?: ActionHistoryItem[];
  createdAt?: FirestoreTimestamp | null;
}

interface EditLogFormState {
  meetingDate: string;
  memberName: string;
  memberEmail: string;
  department: string;
  rawMemo: string;
  privateMemo: string;
  transcript: string;
  docUrl: string;
  overview: string;
  issues: string;
  background: string;
  direction: string;
  riskLevel: RiskLevel;
  managerActionsText: string;
  memberActionsText: string;
}

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
}

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

interface GoogleDocStructuralElement {
  paragraph?: { elements?: Array<{ textRun?: { content?: string } }> };
  table?: { tableRows?: Array<{ tableCells?: Array<{ content?: GoogleDocStructuralElement[] }> }> };
  tableOfContents?: { content?: GoogleDocStructuralElement[] };
}

interface GoogleDocTab {
  tabProperties?: { title?: string };
  documentTab?: { body?: { content?: GoogleDocStructuralElement[] } };
  childTabs?: GoogleDocTab[];
}

interface GoogleDocResponse {
  title?: string;
  body?: { content?: GoogleDocStructuralElement[] };
  tabs?: GoogleDocTab[];
}

const getTodayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const getCurrentMonthPrefix = () => getTodayISO().slice(0, 7);

const getNowFullLabel = () =>
  new Date().toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

const formatTimestamp = (ts?: FirestoreTimestamp | null) => {
  if (!ts || typeof ts.toDate !== 'function') return 'たった今';
  return ts.toDate().toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const formatActionShortDate = (item: ActionItem) => {
  if (item.createdAt && typeof item.createdAt.toDate === 'function') {
    return item.createdAt.toDate().toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' });
  }
  if (item.meetingDate) {
    const parts = item.meetingDate.split('-');
    return parts.length === 3 ? `${Number(parts[1])}/${Number(parts[2])}` : item.meetingDate;
  }
  return '今日';
};

const extractDocIdFromUrl = (url: string): string | null => {
  const trimmed = url.trim();
  const pathMatch = trimmed.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
  if (pathMatch?.[1]) return pathMatch[1];
  const idParamMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  return idParamMatch?.[1] || null;
};

const extractTextFromElements = (elements?: GoogleDocStructuralElement[]): string => {
  if (!Array.isArray(elements)) return '';
  const chunks: string[] = [];
  for (const el of elements) {
    if (el.paragraph?.elements) {
      chunks.push(el.paragraph.elements.map((p) => p.textRun?.content || '').join('').replace(/\u000b/g, '\n'));
    } else if (el.table?.tableRows) {
      for (const row of el.table.tableRows) {
        const cells = (row.tableCells || []).map((c) => extractTextFromElements(c.content).trim()).filter(Boolean);
        if (cells.length > 0) chunks.push(cells.join(' ｜ '));
      }
      chunks.push('\n');
    } else if (el.tableOfContents?.content) {
      chunks.push(extractTextFromElements(el.tableOfContents.content));
    }
  }
  return chunks.join('');
};

const flattenDocTabs = (tabs?: GoogleDocTab[]): GoogleDocTab[] => {
  if (!Array.isArray(tabs)) return [];
  const res: GoogleDocTab[] = [];
  for (const tab of tabs) {
    res.push(tab);
    if (tab.childTabs?.length) res.push(...flattenDocTabs(tab.childTabs));
  }
  return res;
};

const extractFullTextFromGoogleDoc = (docData: GoogleDocResponse): string => {
  const allTabs = flattenDocTabs(docData.tabs);
  let rawText = '';
  if (allTabs.length > 0) {
    rawText = allTabs
      .map((tab) => {
        const title = tab.tabProperties?.title?.trim();
        const body = extractTextFromElements(tab.documentTab?.body?.content).trim();
        if (!body) return '';
        return allTabs.length > 1 && title ? `【${title}】\n${body}` : body;
      })
      .filter(Boolean)
      .join('\n\n');
  } else {
    rawText = extractTextFromElements(docData.body?.content);
  }
  return rawText.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
};

const parseTranscriptLine = (line: string, managerName: string, memberName: string) => {
  const match = line.match(/^([^：:]{1,24})[：:]\s*(.+)$/);
  if (!match) return { speaker: '', body: line, role: 'unknown' as const };
  const speaker = match[1].trim();
  const body = match[2].trim();
  if (speaker === '部長' || speaker.includes('マネージャー') || (managerName && speaker.includes(managerName))) {
    return { speaker, body, role: 'manager' as const };
  }
  if (speaker === '部員' || (memberName && speaker.includes(memberName))) {
    return { speaker, body, role: 'member' as const };
  }
  return { speaker, body, role: 'unknown' as const };
};

const buildFallbackSummary = (memberName: string, rawMemo: string, transcript: string): AISummaryResult => {
  const combined = `${rawMemo}\n${transcript}`.trim();
  const lines = combined.split(/[\n。]+/).map((s) => s.trim()).filter((s) => s.length >= 4);
  const highRiskWords = ['転職', '退職', '辞めたい', '限界', '離職', '休職', 'メンタル'];
  const warnWords = ['不安', '合わない', 'ミスマッチ', '残業', '忙しい', 'きつい', '異動', '不満'];
  const hasHighRisk = highRiskWords.some((w) => combined.includes(w));
  const hasWarn = warnWords.some((w) => combined.includes(w));
  const riskLevel: RiskLevel = hasHighRisk ? '高リスク' : hasWarn ? '要注意' : '通常';
  const issueLines = lines.filter((l) => /課題|不安|転職|退職|合わない|困って|忙しい|残業|希望|悩み|改善|難しい/.test(l));

  return {
    overview: lines.length > 0
      ? `${memberName}さんとの1on1を実施。${lines.slice(0, 2).join('。')}。`
      : `${memberName}さんとの定期1on1を実施し、業務状況と今後の方向性を確認した。`,
    issues: issueLines.length > 0
      ? `${issueLines.slice(0, 2).join('。')}。`
      : rawMemo.trim() || '大きな阻害要因は顕在化していないが、継続的な業務負荷の確認が必要。',
    background: transcript.trim().length > 30
      ? '面談内の発言内容より、現在の担当業務・環境面でのギャップや負荷状況が背景にあると推察される。'
      : '日々の業務進行とキャリア志向のすり合わせ過程で挙がった内容。',
    direction: hasHighRisk
      ? '本人の強みやキャリア志向を丁寧に再確認し、業務内容の再調整や配置転換の可能性も含めて継続活躍できる環境を早急に検討する。'
      : hasWarn
      ? '業務負荷や役割のミスマッチを早期に解消するため、定期的なフォローと業務配分の見直しを進める。'
      : '現在の強みを伸ばしつつ、来月に向けた具体的な目標とサポート体制を維持する。',
    managerActions: hasHighRisk
      ? [`${memberName}さんの強みを活かせる業務再配分・配置転換案を検討する`, '2週間以内にフォロー面談を設定する']
      : hasWarn
      ? [`${memberName}さんの現在の業務負荷と優先度を見直す調整を行う`, '次回1on1までに改善状況の中間確認を入れる']
      : [`${memberName}さんの成長目標に沿った業務アサイン・サポートを継続する`],
    memberActions: hasHighRisk
      ? ['やりがいを感じた仕事と今後挑戦したい領域を3点整理する', '負担が大きい作業を書き出し次回面談で共有する']
      : hasWarn
      ? ['抱えている業務の中で改善・調整したい作業をリストアップする', '来月に向けた優先タスクの進め方を整理する']
      : ['今月の振り返りと来月チャレンジしたい目標を1〜2点まとめる'],
    riskLevel,
  };
};

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [activeTab, setActiveTab] = useState<'overview' | 'record' | 'board' | 'members'>('overview');

  const [members, setMembers] = useState<Member[]>([]);
  const [logs, setLogs] = useState<OneOnOneLog[]>([]);
  const [actions, setActions] = useState<ActionItem[]>([]);

  const [selectedMonth, setSelectedMonth] = useState(getCurrentMonthPrefix());
  const [overviewDeptFilter, setOverviewDeptFilter] = useState('すべて');
  const [overviewSearch, setOverviewSearch] = useState('');
  const [selectedLogId, setSelectedLogId] = useState<string | null>(null);
  const [isEditingLog, setIsEditingLog] = useState(false);
  const [editLogForm, setEditLogForm] = useState<EditLogFormState | null>(null);
  const [isSavingLogEdit, setIsSavingLogEdit] = useState(false);

  const [meetingDate, setMeetingDate] = useState(getTodayISO());
  const [selectedMemberId, setSelectedMemberId] = useState('');
  const [manualMemberName, setManualMemberName] = useState('');
  const [manualMemberEmail, setManualMemberEmail] = useState('');
  const [manualDepartment, setManualDepartment] = useState('');
  const [rawMemo, setRawMemo] = useState('');
  const [privateMemo, setPrivateMemo] = useState('');
  const [transcript, setTranscript] = useState('');
  const [docUrl, setDocUrl] = useState('');
  const [omitTranscriptOnSave, setOmitTranscriptOnSave] = useState(false);

  const [isFetchingDoc, setIsFetchingDoc] = useState(false);
  const [docFetchStatus, setDocFetchStatus] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [recordingState, setRecordingState] = useState<RecordingState>('idle');
  const [interimText, setInterimText] = useState('');
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const keepRecordingRef = useRef(false);

  const [isSummarizing, setIsSummarizing] = useState(false);
  const [summaryThinkingText, setSummaryThinkingText] = useState('');
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summarySource, setSummarySource] = useState<'ai' | 'fallback' | null>(null);
  const [summaryDraft, setSummaryDraft] = useState<AISummaryResult | null>(null);
  const [selectedManagerActions, setSelectedManagerActions] = useState<boolean[]>([]);
  const [selectedMemberActions, setSelectedMemberActions] = useState<boolean[]>([]);
  const [isSavingLog, setIsSavingLog] = useState(false);
  const abortSummaryRef = useRef<AbortController | null>(null);
  const summaryCancelledRef = useRef(false);

  const [boardSearch, setBoardSearch] = useState('');
  const [boardDeptFilter, setBoardDeptFilter] = useState('すべて');
  const [boardUrgentOnly, setBoardUrgentOnly] = useState(false);
  const [selectedActionId, setSelectedActionId] = useState<string | null>(null);
  const [modalCommentText, setModalCommentText] = useState('');
  const [isPostingComment, setIsPostingComment] = useState(false);
  const [draggedActionId, setDraggedActionId] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<ActionStatus | null>(null);

  const [newMemberName, setNewMemberName] = useState('');
  const [newMemberEmail, setNewMemberEmail] = useState('');
  const [newMemberDept, setNewMemberDept] = useState('');
  const [newMemberRole, setNewMemberRole] = useState<MemberRole>('部員');
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [editMemberForm, setEditMemberForm] = useState<{
    name: string; email: string; department: string; role: MemberRole;
  }>({ name: '', email: '', department: '', role: '部員' });

  useEffect(() => onAuthStateChanged(auth, (u) => setUser(u)), []);

  useEffect(() => {
    const unsubMembers = onSnapshot(collection(db, 'members'), (snap) => {
      setMembers(snap.docs.map((d) => ({ id: d.id, ...d.data() })) as Member[]);
    });
    const unsubLogs = onSnapshot(query(collection(db, 'oneOnOneLogs'), orderBy('createdAt', 'desc')), (snap) => {
      setLogs(snap.docs.map((d) => ({ id: d.id, ...d.data() })) as OneOnOneLog[]);
    });
    const unsubActions = onSnapshot(query(collection(db, 'oneOnOneActions'), orderBy('createdAt', 'desc')), (snap) => {
      setActions(snap.docs.map((d) => ({ id: d.id, ...d.data() })) as ActionItem[]);
    });
    return () => { unsubMembers(); unsubLogs(); unsubActions(); };
  }, []);

  useEffect(() => () => {
    keepRecordingRef.current = false;
    recognitionRef.current?.stop();
    abortSummaryRef.current?.abort();
  }, []);

  const handleLogin = async () => {
    try { await signInWithPopup(auth, provider); } catch { alert('ログインに失敗しました'); }
  };

  const handleLogout = async () => {
    if (confirm('ログアウトしますか？')) {
      sessionStorage.removeItem(GDOCS_TOKEN_STORAGE_KEY);
      sessionStorage.removeItem(GDOCS_TOKEN_EXPIRY_KEY);
      await signOut(auth);
    }
  };

  const handleJumpToRecordForMember = (memberId: string) => {
    setSelectedMemberId(memberId);
    setMeetingDate(getTodayISO());
    setActiveTab('record');
  };

  const requestGoogleDocsAccessToken = async (forceRefresh = false): Promise<string> => {
    if (!forceRefresh) {
      const cached = sessionStorage.getItem(GDOCS_TOKEN_STORAGE_KEY);
      const exp = Number(sessionStorage.getItem(GDOCS_TOKEN_EXPIRY_KEY) || '0');
      if (cached && Date.now() < exp) return cached;
    }
    const docsProvider = new GoogleAuthProvider();
    docsProvider.addScope('https://www.googleapis.com/auth/documents.readonly');
    const params: Record<string, string> = {};
    if (user?.email) params.login_hint = user.email;
    if (forceRefresh) params.prompt = 'consent';
    docsProvider.setCustomParameters(params);

    const result = await signInWithPopup(auth, docsProvider);
    const token = GoogleAuthProvider.credentialFromResult(result)?.accessToken;
    if (!token) throw new Error('Googleドキュメントの読み取りトークンを取得できませんでした。');
    sessionStorage.setItem(GDOCS_TOKEN_STORAGE_KEY, token);
    sessionStorage.setItem(GDOCS_TOKEN_EXPIRY_KEY, String(Date.now() + 50 * 60 * 1000));
    return token;
  };

  const handleImportGoogleDoc = async () => {
    const docId = extractDocIdFromUrl(docUrl);
    if (!docId) {
      setDocFetchStatus({ type: 'error', text: '有効なGoogleドキュメントURLを入力してください。' });
      return;
    }
    setIsFetchingDoc(true);
    setDocFetchStatus(null);
    try {
      let token = await requestGoogleDocsAccessToken(false);
      const apiUrl = `https://docs.googleapis.com/v1/documents/${docId}?includeTabsContent=true`;
      let response = await fetch(apiUrl, { headers: { Authorization: `Bearer ${token}` } });

      if (response.status === 401) {
        sessionStorage.removeItem(GDOCS_TOKEN_STORAGE_KEY);
        token = await requestGoogleDocsAccessToken(true);
        response = await fetch(apiUrl, { headers: { Authorization: `Bearer ${token}` } });
      }

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        const rawMsg: string = errData?.error?.message || '';
        if (response.status === 403 && (rawMsg.includes('Google Docs API has not been used') || rawMsg.includes('is disabled'))) {
          throw new Error('Google Cloud Console（one-on-one-log）で「Google Docs API」を有効化してください。');
        }
        if (response.status === 403) throw new Error('このドキュメントの閲覧権限がないか、社内ポリシーでブロックされています。');
        if (response.status === 404) throw new Error('ドキュメントが見つかりませんでした。URLをご確認ください。');
        throw new Error(rawMsg || `ドキュメント取得エラー (${response.status})`);
      }

      const docData = (await response.json()) as GoogleDocResponse;
      const extractedText = extractFullTextFromGoogleDoc(docData);
      if (!extractedText) {
        setDocFetchStatus({ type: 'error', text: 'ドキュメント内にテキストが見つかりませんでした。' });
        return;
      }

      if (transcript.trim()) {
        const overwrite = confirm('現在の会話ログ欄を上書きしますか？（「キャンセル」で末尾に追記）');
        setTranscript((prev) => (overwrite ? extractedText : `${prev}\n\n${extractedText}`));
      } else {
        setTranscript(extractedText);
      }
      setDocFetchStatus({
        type: 'success',
        text: `✓「${docData.title || 'ドキュメント'}」から読み込みました（${extractedText.length.toLocaleString()}文字）`,
      });
    } catch (err: unknown) {
      setDocFetchStatus({ type: 'error', text: `⚠️ ${err instanceof Error ? err.message : '読み込みに失敗しました'}` });
    } finally {
      setIsFetchingDoc(false);
    }
  };

  const startRecognitionEngine = () => {
    const win = window as unknown as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor };
    const SpeechRec = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!SpeechRec) {
      alert('お使いのブラウザは音声文字起こしに未対応です。Chrome または Edge をご利用ください。');
      return;
    }
    keepRecordingRef.current = false;
    recognitionRef.current?.stop();

    const recognition = new SpeechRec();
    recognition.lang = 'ja-JP';
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onresult = (event) => {
      let finalChunk = '';
      let interimChunk = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        if (res.isFinal) finalChunk += res[0].transcript;
        else interimChunk += res[0].transcript;
      }
      setInterimText(interimChunk);
      if (finalChunk.trim()) {
        const line = finalChunk.trim();
        setTranscript((prev) => (prev ? `${prev}\n${line}` : line));
      }
    };
    recognition.onerror = (event) => {
      if (event.error === 'not-allowed') {
        alert('マイクの使用が許可されていません。');
        keepRecordingRef.current = false;
        setRecordingState('idle');
        setInterimText('');
      }
    };
    recognition.onend = () => {
      if (keepRecordingRef.current) {
        try { recognition.start(); } catch { keepRecordingRef.current = false; setRecordingState('idle'); }
      } else {
        setInterimText('');
      }
    };

    recognitionRef.current = recognition;
    keepRecordingRef.current = true;
    setRecordingState('recording');
    recognition.start();
  };

  const handleMuteRecording = () => {
    keepRecordingRef.current = false;
    recognitionRef.current?.stop();
    setInterimText('');
    setRecordingState('muted');
  };

  const handleStopRecording = () => {
    keepRecordingRef.current = false;
    recognitionRef.current?.stop();
    setInterimText('');
    setRecordingState('idle');
  };

  const getTargetMemberInfo = () => {
    const found = members.find((m) => m.id === selectedMemberId);
    if (found) return { name: found.name, email: found.email.toLowerCase(), department: found.department };
    return {
      name: manualMemberName.trim(),
      email: manualMemberEmail.trim().toLowerCase(),
      department: manualDepartment.trim() || '未設定',
    };
  };

  const applySummaryDraft = (result: AISummaryResult, source: 'ai' | 'fallback') => {
    setSummaryDraft(result);
    setSummarySource(source);
    setSummaryError(null);
    setSelectedManagerActions(result.managerActions.map(() => true));
    setSelectedMemberActions(result.memberActions.map(() => true));
  };

  const handleUseBackupSummary = () => {
    const target = getTargetMemberInfo();
    if (!target.name) { alert('先に対象の部員を選択（または氏名を入力）してください。'); return; }
    applySummaryDraft(buildFallbackSummary(target.name, rawMemo, transcript), 'fallback');
  };

  const handleCancelSummary = (useInstantFallback = false) => {
    summaryCancelledRef.current = true;
    abortSummaryRef.current?.abort();
    setIsSummarizing(false);
    setSummaryThinkingText('');
    if (useInstantFallback) handleUseBackupSummary();
  };

  const handleGenerateSummary = async () => {
    const target = getTargetMemberInfo();
    if (!target.name) { alert('先に対象の部員を選択（または氏名を入力）してください。'); return; }
    if (!rawMemo.trim() && !transcript.trim()) { alert('ざっくりメモ、または会話ログを入力してください。'); return; }
    if (recordingState === 'recording') handleMuteRecording();

    summaryCancelledRef.current = false;
    setSummaryError(null);
    setIsSummarizing(true);
    setSummaryThinkingText('Gemini AIで面談内容を分析中...');

    try {
      if (!GEMINI_API_KEY) {
        throw new Error('Vercelに環境変数 VITE_GEMINI_API_KEY が設定されていないか、再デプロイ前です。');
      }
      const managerDisplayName = user?.displayName || '面談担当者（部長）';
      const prompt = `あなたは企業内の1on1マネジメント支援AIです。以下の「ざっくりメモ」と「会話ログ」を読み取り、事実に即した正確な面談要約と双方のネクストアクションをJSON形式のみで出力してください。

【厳守ルール】
1. 実際に言及された事実・発言のみに基づいて整理し、話されていない転職意向や不満を勝手に推測・創作しないこと。
2. 話者名がある場合は面談担当者「${managerDisplayName}」と対象部員「${target.name}」を区別し、ない場合や途中省略がある場合は文脈と「ざっくりメモ」から自然に補完すること。
3. managerActionsは「部長側が引き受けた確認・調整・フォロー」、memberActionsは「対象部員本人が取り組む業務・準備・振り返り」を具体的に分けること。
4. riskLevelは離職・休職・深刻な不調等の兆候が明確な場合のみ「高リスク」、業務過多や強い悩みがある場合のみ「要注意」、それ以外は「通常」とすること。

【面談担当者】${managerDisplayName}
【対象部員】${target.name}（所属：${target.department}）
【ざっくりメモ】
${rawMemo || 'なし'}
【会話ログ】
${transcript || 'なし'}

【出力JSON形式】
{
  "overview": "面談全体の簡潔で的確な要約（2〜3文）",
  "issues": "面談で挙がった現状の課題・論点",
  "background": "その課題が生じている背景・要因",
  "direction": "話し合いで合意した解決の方向性・今後の方針",
  "managerActions": ["部長側が実行する具体的なネクストアクション"],
  "memberActions": ["対象部員本人が実行する具体的なネクストアクション"],
  "riskLevel": "通常 または 要注意 または 高リスク"
}`;

      const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=" + GEMINI_API_KEY;
      let lastErrorMsg = 'AIサーバーとの通信に失敗しました';

      for (let attempt = 0; attempt < 2; attempt++) {
        if (summaryCancelledRef.current) return;
        if (attempt > 0) {
          setSummaryThinkingText('サーバー混雑のため再接続中...');
          await new Promise((r) => setTimeout(r, 1500));
        }
        const controller = new AbortController();
        abortSummaryRef.current = controller;
        const timeoutId = setTimeout(() => controller.abort(), 25000);

        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
            }),
          });
          clearTimeout(timeoutId);

          if (!response.ok) {
            const errJson = await response.json().catch(() => ({}));
            lastErrorMsg = errJson?.error?.message || `エラー (${response.status})`;
            if (response.status === 503 && attempt === 0) continue;
            break;
          }

          const data = await response.json();
          const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
          const parsed = JSON.parse(rawText.replace(/```json\n?|\n?```/g, '').trim()) as Partial<AISummaryResult>;
          const normalized: AISummaryResult = {
            overview: parsed.overview || '',
            issues: parsed.issues || '',
            background: parsed.background || '',
            direction: parsed.direction || '',
            managerActions: Array.isArray(parsed.managerActions) ? parsed.managerActions : [],
            memberActions: Array.isArray(parsed.memberActions) ? parsed.memberActions : [],
            riskLevel: parsed.riskLevel === '高リスク' || parsed.riskLevel === '要注意' ? parsed.riskLevel : '通常',
          };
          if (!summaryCancelledRef.current) applySummaryDraft(normalized, 'ai');
          return;
        } catch (err: unknown) {
          clearTimeout(timeoutId);
          if (summaryCancelledRef.current) return;
          const isAbort = typeof err === 'object' && err !== null && 'name' in err && (err as { name?: string }).name === 'AbortError';
          lastErrorMsg = isAbort ? 'AI応答がタイムアウトしました' : err instanceof Error ? err.message : '通信エラーが発生しました';
        }
      }
      if (!summaryCancelledRef.current) setSummaryError(lastErrorMsg);
    } catch (err: unknown) {
      if (!summaryCancelledRef.current) setSummaryError(err instanceof Error ? err.message : 'AI要約エラーが発生しました');
    } finally {
      if (!summaryCancelledRef.current) {
        setIsSummarizing(false);
        setSummaryThinkingText('');
      }
    }
  };

  const handleSaveOneOnOne = async () => {
    if (!user) return;
    const target = getTargetMemberInfo();
    if (!target.name || !target.email) {
      alert('対象部員の氏名とメールアドレスを入力（またはマスタから選択）してください。');
      return;
    }
    if (recordingState !== 'idle') handleStopRecording();

    const finalSummary = summaryDraft || buildFallbackSummary(target.name, rawMemo, transcript);
    setIsSavingLog(true);
    try {
      const managerEmail = (user.email || '').toLowerCase();
      const managerName = user.displayName || '部長';
      const cleanManagerActions = finalSummary.managerActions.filter((t) => t.trim());
      const cleanMemberActions = finalSummary.memberActions.filter((t) => t.trim());

      const logRef = await addDoc(collection(db, 'oneOnOneLogs'), {
        meetingDate,
        memberName: target.name,
        memberEmail: target.email,
        department: target.department,
        managerName,
        managerEmail,
        rawMemo: rawMemo.trim(),
        privateMemo: privateMemo.trim(),
        transcript: omitTranscriptOnSave ? '' : transcript.trim(),
        docUrl: docUrl.trim(),
        aiSummary: { ...finalSummary, managerActions: cleanManagerActions, memberActions: cleanMemberActions },
        createdAt: serverTimestamp(),
      });

      const defaultPriority: ActionPriority = finalSummary.riskLevel === '高リスク' ? '急ぎ' : '通常';
      const managerItems = finalSummary.managerActions
        .filter((text, idx) => text.trim() && (selectedManagerActions[idx] ?? true))
        .map((title) => ({ title: title.trim(), owner: '部長' as ActionOwner }));
      const memberItems = finalSummary.memberActions
        .filter((text, idx) => text.trim() && (selectedMemberActions[idx] ?? true))
        .map((title) => ({ title: title.trim(), owner: '部員' as ActionOwner }));
      const allItems = [...managerItems, ...memberItems];

      if (allItems.length > 0) {
        await Promise.all(
          allItems.map((item) =>
            addDoc(collection(db, 'oneOnOneActions'), {
              logId: logRef.id,
              meetingDate,
              title: item.title,
              detail: `${meetingDate} の1on1（${target.name}）より抽出：${finalSummary.direction}`,
              status: '未着手',
              priority: defaultPriority,
              owner: item.owner,
              memberName: target.name,
              memberEmail: target.email,
              department: target.department,
              managerName,
              managerEmail,
              history: [{
                id: `${Date.now()}_init`,
                type: 'comment',
                text: `1on1記録から${item.owner}向けネクストアクションを登録しました`,
                actorName: managerName,
                createdAtLabel: getNowFullLabel(),
              }],
              createdAt: serverTimestamp(),
            })
          )
        );
      }

      setRawMemo(''); setPrivateMemo(''); setTranscript(''); setDocUrl('');
      setDocFetchStatus(null); setSummaryDraft(null); setSummarySource(null); setSummaryError(null);
      setSelectedManagerActions([]); setSelectedMemberActions([]);

      alert(`✅ ${target.name}さんの1on1ログを保存しました！\n🔒 部長用 ${managerItems.length}件 ／ 対象者用 ${memberItems.length}件を専用ボードへ登録しました。`);
      setActiveTab('overview');
    } catch {
      alert('保存に失敗しました。Firestoreの設定を確認してください。');
    } finally {
      setIsSavingLog(false);
    }
  };

  const openLogModal = (log: OneOnOneLog) => {
    setSelectedLogId(log.id);
    setIsEditingLog(false);
    setEditLogForm(null);
  };

  const startEditLog = (log: OneOnOneLog) => {
    const managerList = log.aiSummary?.managerActions ?? log.aiSummary?.nextActions ?? [];
    const memberList = log.aiSummary?.memberActions ?? [];
    setEditLogForm({
      meetingDate: log.meetingDate || getTodayISO(),
      memberName: log.memberName || '',
      memberEmail: log.memberEmail || '',
      department: log.department || '',
      rawMemo: log.rawMemo || '',
      privateMemo: log.privateMemo || '',
      transcript: log.transcript || '',
      docUrl: log.docUrl || '',
      overview: log.aiSummary?.overview || '',
      issues: log.aiSummary?.issues || '',
      background: log.aiSummary?.background || '',
      direction: log.aiSummary?.direction || '',
      riskLevel: log.aiSummary?.riskLevel || '通常',
      managerActionsText: managerList.join('\n'),
      memberActionsText: memberList.join('\n'),
    });
    setIsEditingLog(true);
  };

  const handleSaveLogEdit = async (log: OneOnOneLog) => {
    if (!editLogForm) return;
    const nextName = editLogForm.memberName.trim();
    const nextEmail = editLogForm.memberEmail.trim().toLowerCase();
    const nextDept = editLogForm.department.trim() || '未設定';
    if (!nextName || !nextEmail) { alert('対象部員の氏名とメールアドレスは必須です。'); return; }

    setIsSavingLogEdit(true);
    try {
      const updatedManagerActions = editLogForm.managerActionsText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const updatedMemberActions = editLogForm.memberActionsText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

      await updateDoc(doc(db, 'oneOnOneLogs', log.id), {
        meetingDate: editLogForm.meetingDate,
        memberName: nextName,
        memberEmail: nextEmail,
        department: nextDept,
        rawMemo: editLogForm.rawMemo.trim(),
        privateMemo: editLogForm.privateMemo.trim(),
        transcript: editLogForm.transcript.trim(),
        docUrl: editLogForm.docUrl.trim(),
        aiSummary: {
          overview: editLogForm.overview.trim(),
          issues: editLogForm.issues.trim(),
          background: editLogForm.background.trim(),
          direction: editLogForm.direction.trim(),
          riskLevel: editLogForm.riskLevel,
          managerActions: updatedManagerActions,
          memberActions: updatedMemberActions,
        },
      });

      const linkedActions = actions.filter((a) => a.logId === log.id);
      if (linkedActions.length > 0) {
        await Promise.all(
          linkedActions.map((a) =>
            updateDoc(doc(db, 'oneOnOneActions', a.id), {
              memberName: nextName,
              memberEmail: nextEmail,
              department: nextDept,
              meetingDate: editLogForm.meetingDate,
            })
          )
        );
      }
      setIsEditingLog(false);
      setEditLogForm(null);
      alert('✅ 1on1記録を更新しました！');
    } catch {
      alert('更新に失敗しました。');
    } finally {
      setIsSavingLogEdit(false);
    }
  };

  const handleChangeActionStatus = async (item: ActionItem, nextStatus: ActionStatus) => {
    if (item.status === nextStatus) return;
    const entry: ActionHistoryItem = {
      id: `${Date.now()}_st`,
      type: 'status',
      text: `ステータスを「${item.status}」から「${nextStatus}」に変更しました`,
      actorName: user?.displayName || '担当者',
      createdAtLabel: getNowFullLabel(),
    };
    await updateDoc(doc(db, 'oneOnOneActions', item.id), { status: nextStatus, history: arrayUnion(entry) });
  };

  const handleChangeActionPriority = async (item: ActionItem, nextPriority: ActionPriority) => {
    if (item.priority === nextPriority) return;
    const entry: ActionHistoryItem = {
      id: `${Date.now()}_pr`,
      type: 'priority',
      text: `優先度を「${item.priority}」から「${nextPriority}」に変更しました`,
      actorName: user?.displayName || '担当者',
      createdAtLabel: getNowFullLabel(),
    };
    await updateDoc(doc(db, 'oneOnOneActions', item.id), { priority: nextPriority, history: arrayUnion(entry) });
  };

  const handleAddActionComment = async (item: ActionItem) => {
    const text = modalCommentText.trim();
    if (!text || isPostingComment) return;
    setIsPostingComment(true);
    try {
      const entry: ActionHistoryItem = {
        id: `${Date.now()}_cm`,
        type: 'comment',
        text,
        actorName: user?.displayName || '担当者',
        createdAtLabel: getNowFullLabel(),
      };
      await updateDoc(doc(db, 'oneOnOneActions', item.id), { history: arrayUnion(entry) });
      setModalCommentText('');
    } finally {
      setIsPostingComment(false);
    }
  };

  const handleDeleteLog = async (log: OneOnOneLog) => {
    if (!confirm(`${log.meetingDate} の「${log.memberName}」の1on1ログを削除しますか？`)) return;
    await deleteDoc(doc(db, 'oneOnOneLogs', log.id));
    if (selectedLogId === log.id) { setSelectedLogId(null); setIsEditingLog(false); }
  };

  const handleDeleteAction = async (item: ActionItem) => {
    if (!confirm(`課題「${item.title}」を削除しますか？`)) return;
    await deleteDoc(doc(db, 'oneOnOneActions', item.id));
    if (selectedActionId === item.id) setSelectedActionId(null);
  };

  const handleAddMember = async () => {
    if (!newMemberName.trim() || !newMemberEmail.trim() || !newMemberDept.trim()) {
      alert('氏名・メールアドレス・部署を入力してください。');
      return;
    }
    await addDoc(collection(db, 'members'), {
      name: newMemberName.trim(),
      email: newMemberEmail.trim().toLowerCase(),
      department: newMemberDept.trim(),
      role: newMemberRole,
      managerEmail: (user?.email || '').toLowerCase(),
    });
    setNewMemberName(''); setNewMemberEmail(''); setNewMemberDept('');
  };

  const startEditMember = (m: Member) => {
    setEditingMemberId(m.id);
    setEditMemberForm({ name: m.name, email: m.email, department: m.department, role: m.role });
  };

  const handleSaveEditMember = async (memberId: string) => {
    if (!editMemberForm.name.trim() || !editMemberForm.email.trim() || !editMemberForm.department.trim()) {
      alert('氏名・メールアドレス・部署は必須です。');
      return;
    }
    await updateDoc(doc(db, 'members', memberId), {
      name: editMemberForm.name.trim(),
      email: editMemberForm.email.trim().toLowerCase(),
      department: editMemberForm.department.trim(),
      role: editMemberForm.role,
    });
    setEditingMemberId(null);
  };

  if (!user) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-900 via-emerald-950 to-teal-950 flex items-center justify-center p-6 text-left [color-scheme:light]">
        <div className="bg-white p-8 rounded-3xl shadow-2xl border border-white/20 max-w-sm w-full text-center">
          <div className="w-14 h-14 bg-gradient-to-tr from-emerald-600 to-teal-500 rounded-2xl mx-auto mb-4 flex items-center justify-center shadow-lg text-2xl">🤝</div>
          <h1 className="text-2xl font-black tracking-tight text-slate-900 mb-2">1on1 Log AI</h1>
          <p className="text-slate-500 text-xs mb-6 leading-relaxed">
            Google Meet文字起こし連携＆AI要約で1on1を資産に。<br />記録した部長と本人だけのセキュアな面談管理
          </p>
          <button onClick={handleLogin} className="w-full bg-slate-900 hover:bg-slate-800 text-white font-bold py-3 px-5 rounded-xl shadow-md transition-all active:scale-95 flex items-center justify-center gap-2.5 text-sm">
            <span className="bg-white text-slate-900 w-5 h-5 rounded-full flex items-center justify-center font-black text-xs">G</span>
            Googleアカウントでログイン
          </button>
        </div>
      </div>
    );
  }

  const userEmail = (user.email || '').toLowerCase();
  const visibleLogs = logs.filter((l) => l.managerEmail.toLowerCase() === userEmail || l.memberEmail.toLowerCase() === userEmail);
  const visibleActions = actions.filter((a) => {
    const isManager = a.managerEmail.toLowerCase() === userEmail;
    const isMember = a.memberEmail.toLowerCase() === userEmail;
    if (!isManager && !isMember) return false;
    if (isManager && isMember) return true;
    if (a.owner === '両方') return true;
    return isManager ? a.owner === '部長' : a.owner === '部員';
  });

  const allDepartments = Array.from(new Set([...members.map((m) => m.department), ...visibleLogs.map((l) => l.department)])).filter(Boolean);
  const monthLogs = visibleLogs.filter((l) => (l.meetingDate || '').startsWith(selectedMonth));

  // 選択月における部員ごとの実施回数集計
  const monthCountByEmail = new Map<string, number>();
  monthLogs.forEach((l) => {
    const key = l.memberEmail.toLowerCase();
    monthCountByEmail.set(key, (monthCountByEmail.get(key) || 0) + 1);
  });
  const doneMemberCountThisMonth = monthCountByEmail.size;

  // 部員ごとの直近面談におけるリスク度（高リスク・要注意のフォロー見落とし防止用）
  const latestRiskByEmail = new Map<string, RiskLevel>();
  [...visibleLogs]
    .sort((a, b) => (b.meetingDate || '').localeCompare(a.meetingDate || ''))
    .forEach((l) => {
      const key = l.memberEmail.toLowerCase();
      if (!latestRiskByEmail.has(key) && l.aiSummary?.riskLevel) {
        latestRiskByEmail.set(key, l.aiSummary.riskLevel);
      }
    });

  // 同月に2回以上実施したログの「同月○回目」ラベル集計
  const logSessionOrderMap = new Map<string, { index: number; total: number }>();
  const logsByMemberAndMonth = new Map<string, OneOnOneLog[]>();
  visibleLogs.forEach((l) => {
    const ym = (l.meetingDate || '').slice(0, 7);
    if (!ym) return;
    const key = `${l.memberEmail.toLowerCase()}__${ym}`;
    const list = logsByMemberAndMonth.get(key) || [];
    list.push(l);
    logsByMemberAndMonth.set(key, list);
  });
  logsByMemberAndMonth.forEach((group) => {
    if (group.length < 2) return;
    const sortedAsc = [...group].sort((a, b) => {
      const dateCmp = (a.meetingDate || '').localeCompare(b.meetingDate || '');
      if (dateCmp !== 0) return dateCmp;
      const aTime = a.createdAt && typeof a.createdAt.toDate === 'function' ? a.createdAt.toDate().getTime() : 0;
      const bTime = b.createdAt && typeof b.createdAt.toDate === 'function' ? b.createdAt.toDate().getTime() : 0;
      return aTime - bTime;
    });
    sortedAsc.forEach((item, idx) => {
      logSessionOrderMap.set(item.id, { index: idx + 1, total: sortedAsc.length });
    });
  });

  const filteredMembers = members.filter((m) => overviewDeptFilter === 'すべて' || m.department === overviewDeptFilter);

  const filteredLogs = visibleLogs.filter((l) => {
    if (overviewDeptFilter !== 'すべて' && l.department !== overviewDeptFilter) return false;
    const q = overviewSearch.trim().toLowerCase();
    if (!q) return true;
    return [l.memberName, l.memberEmail, l.department, l.rawMemo, l.aiSummary?.overview || '', l.aiSummary?.issues || '', l.aiSummary?.direction || '', l.transcript]
      .join(' ').toLowerCase().includes(q);
  });

  const filteredBoardActions = visibleActions.filter((a) => {
    if (boardDeptFilter !== 'すべて' && a.department !== boardDeptFilter) return false;
    if (boardUrgentOnly && a.priority !== '急ぎ') return false;
    const q = boardSearch.trim().toLowerCase();
    if (!q) return true;
    return [a.title, a.detail, a.memberName, a.department, ...(a.history || []).map((h) => h.text)].join(' ').toLowerCase().includes(q);
  });

  const activeActionCount = visibleActions.filter((a) => a.status !== '完了').length;
  const highRiskCount = visibleLogs.filter((l) => l.aiSummary?.riskLevel === '高リスク').length;
  const selectedLog = visibleLogs.find((l) => l.id === selectedLogId) || null;
  const selectedAction = visibleActions.find((a) => a.id === selectedActionId) || null;
  const currentTargetName = members.find((m) => m.id === selectedMemberId)?.name || manualMemberName.trim() || '対象部員';

  // 記録タブで選択中の部員が、指定月にすでに何回実施済みか判定
  const currentTargetEmail = (
    members.find((m) => m.id === selectedMemberId)?.email || manualMemberEmail
  ).trim().toLowerCase();
  const recordMonthPrefix = (meetingDate || getTodayISO()).slice(0, 7);
  const recordMonthLabel = recordMonthPrefix.includes('-')
    ? `${Number(recordMonthPrefix.split('-')[1])}月`
    : '同月';
  const existingLogsInRecordMonth = currentTargetEmail
    ? visibleLogs.filter(
        (l) =>
          l.memberEmail.toLowerCase() === currentTargetEmail &&
          (l.meetingDate || '').startsWith(recordMonthPrefix)
      ).length
    : 0;

  const boardColumns: { key: ActionStatus; label: string; dot: string; badge: string; bg: string }[] = [
    { key: '未着手', label: '未着手', dot: 'bg-blue-500', badge: 'bg-blue-100 text-blue-700', bg: 'bg-slate-100/80' },
    { key: '対応中', label: '対応中', dot: 'bg-amber-500', badge: 'bg-amber-100 text-amber-700', bg: 'bg-amber-50/50' },
    { key: '完了', label: '完了', dot: 'bg-emerald-500', badge: 'bg-emerald-100 text-emerald-700', bg: 'bg-emerald-50/50' },
  ];

  const riskBadgeStyle = (level?: RiskLevel) => {
    if (level === '高リスク') return 'bg-rose-100 text-rose-700 border-rose-200';
    if (level === '要注意') return 'bg-amber-100 text-amber-700 border-amber-200';
    return 'bg-emerald-50 text-emerald-700 border-emerald-200';
  };

  return (
    <div className="min-h-screen bg-slate-50 font-sans text-slate-800 flex flex-col text-left [color-scheme:light]">
      <header className="bg-white/95 backdrop-blur-sm border-b border-slate-200/80 sticky top-0 z-30">
        <div className="max-w-5xl mx-auto px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 bg-gradient-to-tr from-emerald-600 to-teal-500 rounded-xl flex items-center justify-center text-white font-black text-sm shadow-sm">1</div>
            <div>
              <span className="text-base font-black tracking-tight bg-gradient-to-r from-emerald-700 to-teal-600 bg-clip-text text-transparent block leading-none">1on1 Log AI</span>
              <span className="text-[10px] text-slate-400 font-bold">🔒 部長・本人限定</span>
            </div>
          </div>

          <nav className="flex flex-wrap gap-1 bg-slate-100 p-1 rounded-xl">
            <button onClick={() => setActiveTab('overview')} className={`px-3 py-1.5 rounded-lg font-bold text-xs transition-all ${activeTab === 'overview' ? 'bg-white text-emerald-700 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}>
              📊 実施状況＆ログ
            </button>
            <button onClick={() => setActiveTab('record')} className={`px-3 py-1.5 rounded-lg font-bold text-xs transition-all flex items-center gap-1.5 ${activeTab === 'record' ? 'bg-white text-emerald-700 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}>
              🎙️ 1on1を記録
              {recordingState === 'recording' && <span className="w-2 h-2 bg-rose-500 rounded-full animate-ping" />}
              {recordingState === 'muted' && <span className="text-[10px] bg-amber-100 text-amber-800 px-1.5 rounded">ミュート</span>}
            </button>
            <button onClick={() => setActiveTab('board')} className={`px-3 py-1.5 rounded-lg font-bold text-xs transition-all flex items-center gap-1.5 ${activeTab === 'board' ? 'bg-white text-emerald-700 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}>
              📋 課題ボード
              {activeActionCount > 0 && <span className="bg-emerald-600 text-white text-[10px] px-1.5 py-0.5 rounded-full">{activeActionCount}</span>}
            </button>
            <button onClick={() => setActiveTab('members')} className={`px-3 py-1.5 rounded-lg font-bold text-xs transition-all ${activeTab === 'members' ? 'bg-white text-emerald-700 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}>
              👥 部員マスタ
            </button>
          </nav>

          <div className="flex items-center gap-2.5">
            {user.photoURL ? (
              <img src={user.photoURL} alt="" className="w-7 h-7 rounded-full ring-1 ring-slate-200" />
            ) : (
              <div className="w-7 h-7 rounded-full bg-emerald-100 text-emerald-700 font-bold flex items-center justify-center text-xs">{user.displayName?.[0] || 'U'}</div>
            )}
            <span className="hidden md:inline text-xs font-bold text-slate-700">{user.displayName}</span>
            <button onClick={handleLogout} className="text-[11px] text-slate-500 hover:text-slate-700 border border-slate-200 bg-white px-2 py-1 rounded-lg">ログアウト</button>
          </div>
        </div>
      </header>

      <main className="flex-1 p-3 md:p-5 max-w-5xl w-full mx-auto">
        {activeTab === 'overview' && (
          <div className="space-y-4">
            <div className="bg-white px-4 py-3 rounded-2xl border border-slate-200/80 shadow-sm flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <span className="font-black text-sm text-slate-900 mr-1">サマリー</span>
                <span className="bg-emerald-50 text-emerald-800 font-bold px-2.5 py-1 rounded-lg">
                  今月実施 {doneMemberCountThisMonth}名（延べ{monthLogs.length}回）
                </span>
                <span className="bg-slate-100 text-slate-700 font-bold px-2.5 py-1 rounded-lg">累計 {visibleLogs.length}件</span>
                <span className="bg-amber-50 text-amber-800 font-bold px-2.5 py-1 rounded-lg">未完了アクション {activeActionCount}件</span>
                {highRiskCount > 0 && <span className="bg-rose-50 text-rose-700 font-bold px-2.5 py-1 rounded-lg">要フォロー {highRiskCount}件</span>}
              </div>
              <button onClick={() => setActiveTab('record')} className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold px-4 py-2 rounded-xl shadow-sm transition-all shrink-0">
                🎙️ 1on1を記録する
              </button>
            </div>

            <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-sm space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h3 className="font-bold text-xs md:text-sm text-slate-900">📅 月次実施チェック</h3>
                  <input type="month" value={selectedMonth} onChange={(e) => setSelectedMonth(e.target.value)} className="text-xs font-bold border border-slate-300 rounded-lg px-2 py-1 bg-white text-slate-900 outline-none focus:border-emerald-500" />
                  <span className="text-[11px] text-slate-400">※「✓ 済」の人も「＋追加」から同月2回目以降を記録できます</span>
                </div>
                <div className="flex flex-wrap gap-1">
                  <button onClick={() => setOverviewDeptFilter('すべて')} className={`text-[11px] font-bold px-2.5 py-1 rounded-full ${overviewDeptFilter === 'すべて' ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-600'}`}>すべて</button>
                  {allDepartments.map((d) => (
                    <button key={d} onClick={() => setOverviewDeptFilter(d)} className={`text-[11px] font-bold px-2.5 py-1 rounded-full ${overviewDeptFilter === d ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-600'}`}>{d}</button>
                  ))}
                </div>
              </div>

              {filteredMembers.length === 0 ? (
                <div className="text-center py-4 bg-slate-50 rounded-xl border border-dashed border-slate-200">
                  <button onClick={() => setActiveTab('members')} className="text-xs font-bold text-emerald-700 hover:underline">👥 先に部員マスタを登録する →</button>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                  {filteredMembers.map((m) => {
                    const monthCount = monthCountByEmail.get(m.email.toLowerCase()) || 0;
                    const isDone = monthCount > 0;
                    const latestRisk = latestRiskByEmail.get(m.email.toLowerCase());

                    return (
                      <div key={m.id} className={`px-3 py-2 rounded-xl border flex items-center justify-between gap-1.5 ${isDone ? 'bg-emerald-50/50 border-emerald-200' : 'bg-white border-slate-200'}`}>
                        <div className="min-w-0 flex items-center gap-1.5">
                          <span className="font-bold text-xs text-slate-900 truncate">{m.name}</span>
                          <span className="text-[10px] bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded shrink-0">{m.department}</span>
                          {latestRisk === '高リスク' && (
                            <span className="text-[10px] font-bold bg-rose-100 text-rose-700 px-1.5 py-0.5 rounded shrink-0">高リスク</span>
                          )}
                          {latestRisk === '要注意' && (
                            <span className="text-[10px] font-bold bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded shrink-0">要注意</span>
                          )}
                        </div>
                        {isDone ? (
                          <div className="flex items-center gap-1 shrink-0">
                            <span className="text-[10px] font-bold bg-emerald-600 text-white px-2 py-0.5 rounded-md">
                              {monthCount === 1 ? '✓ 済' : `✓ 済(${monthCount}回)`}
                            </span>
                            <button
                              type="button"
                              title={`${m.name}さんの今月${monthCount + 1}回目の1on1を追加記録する`}
                              onClick={() => handleJumpToRecordForMember(m.id)}
                              className="text-[10px] font-bold bg-white hover:bg-emerald-600 text-emerald-700 hover:text-white border border-emerald-300 px-1.5 py-0.5 rounded-md transition-colors cursor-pointer"
                            >
                              ＋追加
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleJumpToRecordForMember(m.id)}
                            className="text-[10px] font-bold bg-slate-900 hover:bg-emerald-600 text-white px-2 py-0.5 rounded-md shrink-0 transition-colors cursor-pointer"
                          >
                            記録 →
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-sm space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="font-bold text-xs md:text-sm text-slate-900">🗂️ 1on1ログ履歴（{filteredLogs.length}件）</h3>
                  <p className="text-[11px] text-slate-400">※クリックで詳細表示・あとから部署やメールアドレス等の編集も可能</p>
                </div>
                <div className="relative w-full sm:w-60">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-xs">🔍</span>
                  <input type="text" value={overviewSearch} onChange={(e) => setOverviewSearch(e.target.value)} placeholder="氏名・メール・課題で検索..." className="w-full bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-xl pl-8 pr-3 py-1.5 text-xs outline-none focus:border-emerald-500" />
                </div>
              </div>

              {filteredLogs.length === 0 ? (
                <div className="text-center py-8 border border-dashed border-slate-200 rounded-xl">
                  <p className="text-xs text-slate-400">まだ1on1ログがありません</p>
                </div>
              ) : (
                <div className="divide-y divide-slate-100">
                  {filteredLogs.map((log) => {
                    const isManager = log.managerEmail.toLowerCase() === userEmail;
                    const sessionOrder = logSessionOrderMap.get(log.id);
                    return (
                      <div key={log.id} onClick={() => openLogModal(log)} className="cursor-pointer py-3 px-2 hover:bg-slate-50 rounded-xl transition-colors space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-bold text-xs md:text-sm text-slate-900">👤 {log.memberName}</span>
                            <span className="text-[10px] font-bold bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full">{log.department}</span>
                            <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${riskBadgeStyle(log.aiSummary?.riskLevel)}`}>{log.aiSummary?.riskLevel || '通常'}</span>
                            {sessionOrder && (
                              <span className="text-[10px] font-bold bg-teal-50 text-teal-700 border border-teal-200 px-2 py-0.5 rounded-full">
                                同月{sessionOrder.index}回目
                              </span>
                            )}
                            {isManager && log.privateMemo && <span className="text-[10px] font-bold bg-slate-800 text-white px-2 py-0.5 rounded-full">🔒 メモ</span>}
                          </div>
                          <div className="flex items-center gap-2 text-xs">
                            <span className="text-[11px] text-slate-400">{log.meetingDate}</span>
                            {isManager && (
                              <>
                                <button onClick={(e) => { e.stopPropagation(); openLogModal(log); startEditLog(log); }} className="text-[11px] text-emerald-700 hover:bg-emerald-50 font-bold px-2 py-0.5 rounded border border-emerald-200">編集</button>
                                <button onClick={(e) => { e.stopPropagation(); handleDeleteLog(log); }} className="text-[11px] text-red-500 hover:bg-red-50 font-bold px-1.5 py-0.5 rounded">削除</button>
                              </>
                            )}
                          </div>
                        </div>
                        <p className="text-xs text-slate-600 truncate">{log.aiSummary?.overview}</p>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === 'record' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
            <div className="bg-white p-4 md:p-5 rounded-2xl border border-slate-200/80 shadow-sm space-y-3.5">
              <div>
                <h2 className="text-base font-black text-slate-900">🎙️ 1on1を記録する</h2>
                <p className="text-[11px] text-slate-500">Google Meet文字起こしドキュメントのURL読込、または対面録音に対応しています</p>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="text-[11px] font-bold text-slate-600 block mb-1">面談日</label>
                  <input type="date" value={meetingDate} onChange={(e) => setMeetingDate(e.target.value)} className="w-full bg-white text-slate-900 border border-slate-300 rounded-xl px-3 py-1.5 text-xs outline-none focus:border-emerald-500" />
                </div>
                <div>
                  <label className="text-[11px] font-bold text-slate-600 block mb-1">対象部員</label>
                  <select value={selectedMemberId} onChange={(e) => setSelectedMemberId(e.target.value)} className="w-full bg-white text-slate-900 border border-slate-300 rounded-xl px-3 py-1.5 text-xs outline-none focus:border-emerald-500">
                    <option value="">-- 直接入力 --</option>
                    {members.map((m) => <option key={m.id} value={m.id}>{m.name}（{m.department}）</option>)}
                  </select>
                </div>
              </div>

              {!selectedMemberId && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 bg-slate-50 p-2.5 rounded-xl border border-slate-200">
                  <input type="text" placeholder="氏名" value={manualMemberName} onChange={(e) => setManualMemberName(e.target.value)} className="bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-emerald-500" />
                  <input type="email" placeholder="メールアドレス" value={manualMemberEmail} onChange={(e) => setManualMemberEmail(e.target.value)} className="bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-emerald-500" />
                  <input type="text" placeholder="部署名" value={manualDepartment} onChange={(e) => setManualDepartment(e.target.value)} className="bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-emerald-500" />
                </div>
              )}

              {existingLogsInRecordMonth > 0 && (
                <div className="bg-emerald-50/70 border border-emerald-200 text-emerald-800 px-3 py-2 rounded-xl text-[11px] font-bold leading-relaxed">
                  📌 {currentTargetName}さんは{recordMonthLabel}に{existingLogsInRecordMonth}回実施済みです（既存のログは上書きされず、{existingLogsInRecordMonth + 1}回目の記録として追加保存されます）
                </div>
              )}

              <div className="bg-blue-50/60 p-3 rounded-xl border border-blue-200/90 space-y-2">
                <label className="text-[11px] font-bold text-blue-900 block">📄 Google Meet 文字起こしドキュメント連携（URLから自動取得）</label>
                <div className="flex flex-col sm:flex-row gap-1.5">
                  <input type="url" placeholder="https://docs.google.com/document/d/..." value={docUrl} onChange={(e) => { setDocUrl(e.target.value); if (docFetchStatus) setDocFetchStatus(null); }} className="flex-1 bg-white text-slate-900 placeholder:text-slate-400 border border-blue-300 rounded-lg px-3 py-1.5 text-xs outline-none focus:border-blue-600" />
                  <button type="button" onClick={handleImportGoogleDoc} disabled={isFetchingDoc || !docUrl.trim()} className="bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 text-white text-xs font-bold px-3.5 py-1.5 rounded-lg shadow-sm shrink-0 transition-colors">
                    {isFetchingDoc ? '読込中...' : '📥 本文を読み込む'}
                  </button>
                </div>
                {docFetchStatus && (
                  <p className={`text-[11px] font-medium leading-relaxed ${docFetchStatus.type === 'success' ? 'text-emerald-700' : 'text-rose-700'}`}>{docFetchStatus.text}</p>
                )}
              </div>

              <div className={`p-2.5 rounded-xl border transition-all space-y-1.5 ${recordingState === 'recording' ? 'bg-rose-50/80 border-rose-300' : recordingState === 'muted' ? 'bg-amber-50/80 border-amber-300' : 'bg-slate-50 border-slate-200'}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {recordingState === 'idle' && <span className="text-[11px] font-bold text-slate-600">🎙️ 対面マイク文字起こし（サブ機能）</span>}
                    {recordingState === 'recording' && (
                      <span className="text-xs font-extrabold text-rose-700 flex items-center gap-1.5">
                        <span className="w-2 h-2 bg-rose-600 rounded-full animate-ping" />録音・文字起こし中
                      </span>
                    )}
                    {recordingState === 'muted' && <span className="text-xs font-extrabold text-amber-800">🔇 オフレコ（一時ミュート中）</span>}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {recordingState === 'idle' && (
                      <button type="button" onClick={startRecognitionEngine} className="bg-white hover:bg-rose-50 text-rose-600 border border-rose-200 text-[11px] font-bold px-3 py-1 rounded-lg transition-all">🎙️ 録音開始</button>
                    )}
                    {recordingState === 'recording' && (
                      <>
                        <button type="button" onClick={handleMuteRecording} className="bg-amber-500 hover:bg-amber-600 text-white text-[11px] font-bold px-2.5 py-1 rounded-lg">⏸ 一時ミュート</button>
                        <button type="button" onClick={handleStopRecording} className="bg-slate-800 text-white text-[11px] font-bold px-2.5 py-1 rounded-lg">⏹ 終了</button>
                      </>
                    )}
                    {recordingState === 'muted' && (
                      <>
                        <button type="button" onClick={startRecognitionEngine} className="bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold px-2.5 py-1 rounded-lg">🎙️ 再開</button>
                        <button type="button" onClick={handleStopRecording} className="bg-slate-800 text-white text-[11px] font-bold px-2.5 py-1 rounded-lg">⏹ 終了</button>
                      </>
                    )}
                  </div>
                </div>
                {recordingState === 'recording' && <p className="text-[11px] text-rose-700 truncate">{interimText || 'マイク聞き取り中...'}</p>}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] font-bold text-slate-700">🗣️ 会話ログ全文（URL読込・録音・直接編集）</label>
                  {transcript && <span className="text-[10px] text-slate-400">{transcript.length.toLocaleString()}文字</span>}
                </div>
                <textarea rows={5} placeholder="上のURL読込ボタンを押すと自動で本文が入ります。直接コピー＆ペーストや手直しも可能です。" value={transcript} onChange={(e) => setTranscript(e.target.value)} className="w-full bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-xl px-3 py-2 text-xs leading-relaxed outline-none focus:border-emerald-500" />
              </div>

              <div>
                <label className="text-[11px] font-bold text-slate-700 block mb-1">✏️ ざっくりメモ（要点・ミュート箇所の補足ヒント）</label>
                <textarea rows={2} placeholder="例：来期の担当プロジェクトの希望と、現在の業務負荷についてすり合わせ。" value={rawMemo} onChange={(e) => setRawMemo(e.target.value)} className="w-full bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-xl px-3 py-2 text-xs outline-none focus:border-emerald-500" />
              </div>

              <div className="bg-slate-100/80 p-3 rounded-xl border border-slate-200">
                <label className="text-[11px] font-bold text-slate-800 block mb-1">🔒 部長専用・非公開メモ（AI要約には渡されず、対象者にも非表示）</label>
                <textarea rows={2} placeholder="例：オフレコ相談あり。来週人事と配置について相談する。" value={privateMemo} onChange={(e) => setPrivateMemo(e.target.value)} className="w-full bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-lg px-3 py-1.5 text-xs outline-none focus:border-slate-500" />
              </div>

              {!isSummarizing ? (
                <button type="button" onClick={handleGenerateSummary} className="w-full bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white font-bold py-2.5 rounded-xl shadow-sm transition-all text-xs md:text-sm">
                  ✨ AIで面談内容・課題を要約する
                </button>
              ) : (
                <div className="bg-emerald-50 border border-emerald-200 p-2.5 rounded-xl flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-emerald-800">🤖 {summaryThinkingText || '要約を作成中...'}</span>
                  <div className="flex gap-1.5">
                    <button type="button" onClick={() => handleCancelSummary(true)} className="text-[11px] font-bold bg-white text-emerald-700 border border-emerald-300 px-2.5 py-1 rounded-lg">⚡ バックアップ要約へ切替</button>
                    <button type="button" onClick={() => handleCancelSummary(false)} className="text-[11px] font-bold bg-slate-200 text-slate-700 px-2.5 py-1 rounded-lg">停止</button>
                  </div>
                </div>
              )}

              {summaryError && (
                <div className="bg-amber-50 border border-amber-200 text-amber-950 p-3.5 rounded-xl space-y-2.5">
                  <p className="text-xs font-bold leading-relaxed">⚠️ Gemini AIでの要約に失敗しました：{summaryError}</p>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" onClick={handleGenerateSummary} className="bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold px-3 py-1.5 rounded-lg shadow-sm">🔄 もう一度AIで試す</button>
                    <button type="button" onClick={handleUseBackupSummary} className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold px-3 py-1.5 rounded-lg shadow-sm">⚡ バックアップ自動要約で作成する</button>
                  </div>
                </div>
              )}
            </div>

            <div className="bg-white p-4 md:p-5 rounded-2xl border border-slate-200/80 shadow-sm space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-base font-black text-slate-900">📄 要約・課題プレビュー</h3>
                    {summarySource === 'ai' && <span className="text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-300 px-2 py-0.5 rounded-full">✨ Gemini AI生成</span>}
                    {summarySource === 'fallback' && <span className="text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300 px-2 py-0.5 rounded-full">⚡ バックアップ生成</span>}
                  </div>
                  <p className="text-[11px] text-slate-500">部長用・対象者用アクションはお互い非公開で登録されます</p>
                </div>
                {summaryDraft && (
                  <select value={summaryDraft.riskLevel} onChange={(e) => setSummaryDraft({ ...summaryDraft, riskLevel: e.target.value as RiskLevel })} className={`text-xs font-bold px-2.5 py-1 rounded-lg border outline-none ${riskBadgeStyle(summaryDraft.riskLevel)}`}>
                    <option value="通常">通常</option>
                    <option value="要注意">要注意</option>
                    <option value="高リスク">高リスク</option>
                  </select>
                )}
              </div>

              {!summaryDraft ? (
                <div className="text-center py-16 border border-dashed border-slate-200 rounded-xl space-y-1.5">
                  <p className="text-3xl">🤖</p>
                  <p className="text-xs font-bold text-slate-600">GoogleドキュメントのURL読込またはメモ入力後に要約ボタンを押してください</p>
                </div>
              ) : (
                <div className="space-y-3">
                  <div>
                    <label className="text-[11px] font-bold text-slate-500 block mb-0.5">面談概要</label>
                    <textarea rows={2} value={summaryDraft.overview} onChange={(e) => setSummaryDraft({ ...summaryDraft, overview: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 text-xs outline-none focus:border-emerald-500" />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="text-[11px] font-bold text-slate-500 block mb-0.5">現状の課題</label>
                      <textarea rows={2} value={summaryDraft.issues} onChange={(e) => setSummaryDraft({ ...summaryDraft, issues: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 text-xs outline-none focus:border-emerald-500" />
                    </div>
                    <div>
                      <label className="text-[11px] font-bold text-slate-500 block mb-0.5">背景</label>
                      <textarea rows={2} value={summaryDraft.background} onChange={(e) => setSummaryDraft({ ...summaryDraft, background: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 text-xs outline-none focus:border-emerald-500" />
                    </div>
                  </div>
                  <div>
                    <label className="text-[11px] font-bold text-slate-500 block mb-0.5">解決に向けた方向性</label>
                    <textarea rows={2} value={summaryDraft.direction} onChange={(e) => setSummaryDraft({ ...summaryDraft, direction: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 text-xs outline-none focus:border-emerald-500" />
                  </div>

                  <div className="bg-slate-100/80 p-3 rounded-xl border border-slate-200 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold text-slate-900">🔒 部長のアクション（対象者には非公開）</span>
                      <button type="button" onClick={() => { setSummaryDraft({ ...summaryDraft, managerActions: [...summaryDraft.managerActions, ''] }); setSelectedManagerActions((p) => [...p, true]); }} className="text-[11px] font-bold text-slate-700 hover:underline">＋ 追加</button>
                    </div>
                    {summaryDraft.managerActions.map((act, idx) => (
                      <div key={idx} className="flex items-center gap-1.5">
                        <input type="checkbox" checked={selectedManagerActions[idx] ?? true} onChange={(e) => setSelectedManagerActions((p) => p.map((v, i) => (i === idx ? e.target.checked : v)))} className="w-3.5 h-3.5 accent-slate-800" />
                        <input type="text" value={act} onChange={(e) => { const next = [...summaryDraft.managerActions]; next[idx] = e.target.value; setSummaryDraft({ ...summaryDraft, managerActions: next }); }} className="flex-1 bg-white text-slate-900 border border-slate-300 rounded-lg px-2.5 py-1 text-xs outline-none focus:border-slate-500" />
                      </div>
                    ))}
                  </div>

                  <div className="bg-blue-50/60 p-3 rounded-xl border border-blue-200/80 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold text-blue-900">👤 {currentTargetName}のアクション（本人のみ閲覧）</span>
                      <button type="button" onClick={() => { setSummaryDraft({ ...summaryDraft, memberActions: [...summaryDraft.memberActions, ''] }); setSelectedMemberActions((p) => [...p, true]); }} className="text-[11px] font-bold text-blue-700 hover:underline">＋ 追加</button>
                    </div>
                    {summaryDraft.memberActions.map((act, idx) => (
                      <div key={idx} className="flex items-center gap-1.5">
                        <input type="checkbox" checked={selectedMemberActions[idx] ?? true} onChange={(e) => setSelectedMemberActions((p) => p.map((v, i) => (i === idx ? e.target.checked : v)))} className="w-3.5 h-3.5 accent-blue-600" />
                        <input type="text" value={act} onChange={(e) => { const next = [...summaryDraft.memberActions]; next[idx] = e.target.value; setSummaryDraft({ ...summaryDraft, memberActions: next }); }} className="flex-1 bg-white text-slate-900 border border-blue-200 rounded-lg px-2.5 py-1 text-xs outline-none focus:border-blue-500" />
                      </div>
                    ))}
                  </div>

                  <label className="flex items-center gap-2 bg-slate-50 px-3 py-2 rounded-xl border border-slate-200 cursor-pointer">
                    <input type="checkbox" checked={omitTranscriptOnSave} onChange={(e) => setOmitTranscriptOnSave(e.target.checked)} className="w-3.5 h-3.5 accent-emerald-600" />
                    <span className="text-[11px] font-bold text-slate-700">会話ログ全文はDBに保存せず、AI要約と課題のみ残す（センシティブ面談向け）</span>
                  </label>

                  <button type="button" onClick={handleSaveOneOnOne} disabled={isSavingLog} className="w-full bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 text-white font-bold py-2.5 rounded-xl shadow-sm text-xs md:text-sm transition-all">
                    {isSavingLog ? '保存中...' : '💾 ログを保存＆専用ボードへ登録'}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === 'board' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-lg font-black text-slate-900">📋 自分の課題ボード</h2>
                <p className="text-[11px] text-slate-500">🔒 自分宛てのアクションのみ表示（ドラッグ＆ドロップ、右下のボタン、またはクリックで操作）</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-52">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-xs">🔍</span>
                  <input type="text" value={boardSearch} onChange={(e) => setBoardSearch(e.target.value)} placeholder="課題・氏名で検索..." className="w-full bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-xl pl-8 pr-3 py-1.5 text-xs outline-none focus:border-emerald-500" />
                </div>
                <button onClick={() => setBoardUrgentOnly((p) => !p)} className={`text-xs font-bold px-3 py-1.5 rounded-xl border ${boardUrgentOnly ? 'bg-rose-600 text-white border-rose-600' : 'bg-white text-rose-600 border-rose-200'}`}>🔥 急ぎのみ</button>
              </div>
            </div>

            {allDepartments.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <button onClick={() => setBoardDeptFilter('すべて')} className={`text-[11px] font-bold px-2.5 py-1 rounded-full ${boardDeptFilter === 'すべて' ? 'bg-emerald-600 text-white' : 'bg-white text-slate-600 border border-slate-200'}`}>すべて</button>
                {allDepartments.map((d) => (
                  <button key={d} onClick={() => setBoardDeptFilter(d)} className={`text-[11px] font-bold px-2.5 py-1 rounded-full ${boardDeptFilter === d ? 'bg-emerald-600 text-white' : 'bg-white text-slate-600 border border-slate-200'}`}>{d}</button>
                ))}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {boardColumns.map((col) => {
                const colItems = filteredBoardActions
                  .filter((a) => a.status === col.key)
                  .sort((a, b) => Number(b.priority === '急ぎ') - Number(a.priority === '急ぎ'));
                const isDropTarget = dragOverCol === col.key;

                return (
                  <div
                    key={col.key}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dragOverCol !== col.key) setDragOverCol(col.key);
                    }}
                    onDragLeave={(e) => {
                      const nextTarget = e.relatedTarget as Node | null;
                      if (!nextTarget || !e.currentTarget.contains(nextTarget)) {
                        setDragOverCol((prev) => (prev === col.key ? null : prev));
                      }
                    }}
                    onDrop={async (e) => {
                      e.preventDefault();
                      const droppedId = e.dataTransfer.getData('text/plain') || draggedActionId;
                      setDraggedActionId(null);
                      setDragOverCol(null);
                      if (!droppedId) return;
                      const targetItem = visibleActions.find((a) => a.id === droppedId);
                      if (targetItem && targetItem.status !== col.key) {
                        await handleChangeActionStatus(targetItem, col.key);
                      }
                    }}
                    className={`${col.bg} rounded-2xl p-3 border transition-all min-h-[380px] ${
                      isDropTarget ? 'border-emerald-500 ring-2 ring-emerald-300/70 bg-emerald-50/70' : 'border-slate-200/80'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-2.5 px-1">
                      <h3 className="font-bold text-xs md:text-sm text-slate-800 flex items-center gap-1.5">
                        <span className={`w-2 h-2 rounded-full ${col.dot}`} />
                        {col.label}
                      </h3>
                      <span className={`${col.badge} text-[11px] font-bold px-2 py-0.5 rounded-full`}>{colItems.length}</span>
                    </div>

                    <div className="space-y-2">
                      {colItems.length === 0 ? (
                        <div className={`h-20 border border-dashed rounded-xl flex items-center justify-center text-xs transition-colors ${isDropTarget ? 'border-emerald-400 text-emerald-700 bg-white/60 font-bold' : 'border-slate-200 text-slate-400'}`}>
                          {isDropTarget ? 'ここにドロップして移動' : 'なし'}
                        </div>
                      ) : (
                        colItems.map((item) => {
                          const isUrgent = item.priority === '急ぎ';
                          const isDragging = draggedActionId === item.id;
                          return (
                            <div
                              key={item.id}
                              draggable
                              onDragStart={(e) => {
                                setDraggedActionId(item.id);
                                e.dataTransfer.effectAllowed = 'move';
                                e.dataTransfer.setData('text/plain', item.id);
                              }}
                              onDragEnd={() => {
                                setDraggedActionId(null);
                                setDragOverCol(null);
                              }}
                              onClick={() => { setSelectedActionId(item.id); setModalCommentText(''); }}
                              className={`cursor-grab active:cursor-grabbing bg-white px-3 py-2.5 rounded-xl shadow-sm border transition-all hover:shadow hover:border-emerald-300 ${
                                isDragging ? 'opacity-40 scale-[0.98]' : ''
                              } ${
                                col.key === '完了' ? 'opacity-75 border-slate-200' : isUrgent ? 'border-l-4 border-l-rose-500 border-rose-200' : 'border-slate-200/90'
                              }`}
                            >
                              <h4 className={`font-bold text-xs md:text-sm text-slate-900 leading-snug line-clamp-2 ${col.key === '完了' ? 'line-through text-slate-500' : ''}`}>
                                {isUrgent && col.key !== '完了' ? '🔥 ' : ''}
                                {item.title}
                              </h4>

                              <div className="flex items-center justify-between gap-1.5 mt-2 text-[11px] text-slate-500">
                                <div className="flex items-center gap-1 min-w-0">
                                  <span className="truncate font-medium">👤 {item.memberName}</span>
                                  <span className="text-slate-400 shrink-0">· {formatActionShortDate(item)}</span>
                                </div>

                                <div onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()} className="flex items-center gap-1 shrink-0">
                                  {col.key !== '未着手' && (
                                    <button
                                      type="button"
                                      title={col.key === '完了' ? '対応中へ戻す' : '未着手へ戻す'}
                                      onClick={() => handleChangeActionStatus(item, col.key === '完了' ? '対応中' : '未着手')}
                                      className="px-1.5 py-0.5 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-600 text-[10px] font-bold transition-colors cursor-pointer"
                                    >
                                      {col.key === '完了' ? '← 戻す' : '←'}
                                    </button>
                                  )}
                                  {col.key !== '完了' && (
                                    <button
                                      type="button"
                                      onClick={() => handleChangeActionStatus(item, col.key === '未着手' ? '対応中' : '完了')}
                                      className={`px-2 py-0.5 rounded-md text-[10px] font-bold transition-colors cursor-pointer ${
                                        col.key === '未着手'
                                          ? 'bg-emerald-50 hover:bg-emerald-600 text-emerald-700 hover:text-white border border-emerald-200'
                                          : 'bg-slate-800 hover:bg-emerald-600 text-white'
                                      }`}
                                    >
                                      {col.key === '未着手' ? '対応中 →' : '完了 ✓'}
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {activeTab === 'members' && (
          <div className="max-w-3xl mx-auto space-y-4">
            <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-sm space-y-4">
              <div>
                <h3 className="font-bold text-sm text-slate-900">👤 部員の追加</h3>
                <p className="text-xs text-slate-500">氏名・メールアドレス・部署を登録すると1on1記録時に選択できます。</p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="text-[11px] font-bold text-slate-600 block mb-1">氏名</label>
                  <input type="text" placeholder="例：井上陽斗" value={newMemberName} onChange={(e) => setNewMemberName(e.target.value)} className="w-full bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-xl px-3 py-2 text-xs md:text-sm outline-none focus:border-emerald-500" />
                </div>
                <div>
                  <label className="text-[11px] font-bold text-slate-600 block mb-1">メールアドレス</label>
                  <input type="email" placeholder="例：inoue@company.co.jp" value={newMemberEmail} onChange={(e) => setNewMemberEmail(e.target.value)} className="w-full bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-xl px-3 py-2 text-xs md:text-sm outline-none focus:border-emerald-500" />
                </div>
                <div>
                  <label className="text-[11px] font-bold text-slate-600 block mb-1">部署名</label>
                  <input type="text" placeholder="例：営業部" value={newMemberDept} onChange={(e) => setNewMemberDept(e.target.value)} className="w-full bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-xl px-3 py-2 text-xs md:text-sm outline-none focus:border-emerald-500" />
                </div>
                <div>
                  <label className="text-[11px] font-bold text-slate-600 block mb-1">役職</label>
                  <div className="flex gap-2">
                    <select value={newMemberRole} onChange={(e) => setNewMemberRole(e.target.value as MemberRole)} className="flex-1 bg-white text-slate-900 border border-slate-300 rounded-xl px-3 py-2 text-xs md:text-sm outline-none focus:border-emerald-500">
                      <option value="部員">部員</option>
                      <option value="部長">部長</option>
                    </select>
                    <button onClick={handleAddMember} className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-4 py-2 rounded-xl text-xs shrink-0">＋ 追加</button>
                  </div>
                </div>
              </div>

              <div className="pt-3 border-t border-slate-100">
                <h4 className="font-bold text-xs text-slate-700 mb-2.5">登録済み部員マスタ（{members.length}名）</h4>
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
                  {members.length === 0 ? (
                    <p className="text-xs text-slate-400 text-center py-6">まだ登録されていません</p>
                  ) : (
                    members.map((m) =>
                      editingMemberId === m.id ? (
                        <div key={m.id} className="p-3.5 bg-emerald-50/40 space-y-2">
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <input type="text" placeholder="氏名" value={editMemberForm.name} onChange={(e) => setEditMemberForm({ ...editMemberForm, name: e.target.value })} className="bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 text-xs outline-none focus:border-emerald-500" />
                            <input type="email" placeholder="メールアドレス" value={editMemberForm.email} onChange={(e) => setEditMemberForm({ ...editMemberForm, email: e.target.value })} className="bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 text-xs outline-none focus:border-emerald-500" />
                            <input type="text" placeholder="部署名" value={editMemberForm.department} onChange={(e) => setEditMemberForm({ ...editMemberForm, department: e.target.value })} className="bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 text-xs outline-none focus:border-emerald-500" />
                            <select value={editMemberForm.role} onChange={(e) => setEditMemberForm({ ...editMemberForm, role: e.target.value as MemberRole })} className="bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 text-xs outline-none focus:border-emerald-500">
                              <option value="部員">部員</option>
                              <option value="部長">部長</option>
                            </select>
                          </div>
                          <div className="flex justify-end gap-2">
                            <button onClick={() => setEditingMemberId(null)} className="text-xs font-bold text-slate-600 bg-white border border-slate-200 px-3 py-1 rounded-lg">キャンセル</button>
                            <button onClick={() => handleSaveEditMember(m.id)} className="text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 px-3.5 py-1 rounded-lg">保存</button>
                          </div>
                        </div>
                      ) : (
                        <div key={m.id} className="px-3.5 py-2.5 bg-white flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-bold text-slate-900">{m.name}</span>
                            <span className="bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full font-bold text-[11px]">{m.department}</span>
                            <span className="bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-full font-bold text-[11px]">{m.role}</span>
                            <span className="text-slate-500">{m.email}</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button onClick={() => startEditMember(m)} className="text-emerald-700 hover:bg-emerald-50 font-bold px-2 py-0.5 rounded border border-emerald-200 text-[11px]">編集</button>
                            <button onClick={async () => { if (confirm(`${m.name}さんをマスタから削除しますか？`)) await deleteDoc(doc(db, 'members', m.id)); }} className="text-red-500 hover:bg-red-50 font-bold px-2 py-0.5 rounded text-[11px]">削除</button>
                          </div>
                        </div>
                      )
                    )
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </main>

      {selectedLog && (() => {
        const isManagerViewer = selectedLog.managerEmail.toLowerCase() === userEmail;
        const isMemberViewer = selectedLog.memberEmail.toLowerCase() === userEmail;
        const managerList = selectedLog.aiSummary?.managerActions ?? selectedLog.aiSummary?.nextActions ?? [];
        const memberList = selectedLog.aiSummary?.memberActions ?? [];
        const modalSessionOrder = logSessionOrderMap.get(selectedLog.id);

        return (
          <div onClick={() => { setSelectedLogId(null); setIsEditingLog(false); }} className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-50 flex items-center justify-center p-4 text-left">
            <div onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-xl w-full max-h-[88vh] flex flex-col overflow-hidden">
              <div className="px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex items-start justify-between gap-3">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5 mb-1">
                    <span className="text-[11px] font-bold bg-slate-200 text-slate-700 px-2 py-0.5 rounded-full">{selectedLog.meetingDate}</span>
                    <span className="text-[11px] font-bold bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-full">{selectedLog.department}</span>
                    <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full border ${riskBadgeStyle(selectedLog.aiSummary?.riskLevel)}`}>{selectedLog.aiSummary?.riskLevel || '通常'}</span>
                    {modalSessionOrder && (
                      <span className="text-[11px] font-bold bg-teal-50 text-teal-700 border border-teal-200 px-2 py-0.5 rounded-full">
                        同月{modalSessionOrder.index}回目（全{modalSessionOrder.total}回）
                      </span>
                    )}
                  </div>
                  <h3 className="text-base font-black text-slate-900">👤 {selectedLog.memberName} さんの1on1記録</h3>
                  <p className="text-[11px] text-slate-400">{selectedLog.memberEmail}</p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {isManagerViewer && !isEditingLog && (
                    <button onClick={() => startEditLog(selectedLog)} className="text-xs font-bold text-emerald-700 bg-white hover:bg-emerald-50 border border-emerald-300 px-3 py-1 rounded-lg">✏️ 編集</button>
                  )}
                  <button onClick={() => { setSelectedLogId(null); setIsEditingLog(false); }} className="w-7 h-7 rounded-full bg-white border border-slate-200 text-slate-500 font-bold text-xs">✕</button>
                </div>
              </div>

              {isEditingLog && editLogForm ? (
                <div className="flex-1 overflow-y-auto p-5 space-y-3 text-xs">
                  <div className="bg-emerald-50/50 border border-emerald-200 p-3 rounded-xl space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold text-emerald-900">基本情報（部署・メールアドレス・面談日）</span>
                      {members.length > 0 && (
                        <select defaultValue="" onChange={(e) => {
                          const m = members.find((item) => item.id === e.target.value);
                          if (m) setEditLogForm({ ...editLogForm, memberName: m.name, memberEmail: m.email, department: m.department });
                        }} className="bg-white text-slate-800 border border-emerald-300 rounded-lg px-2 py-1 text-[11px] outline-none">
                          <option value="">マスタから自動入力...</option>
                          {members.map((m) => <option key={m.id} value={m.id}>{m.name}（{m.department}）</option>)}
                        </select>
                      )}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div>
                        <label className="text-[10px] font-bold text-slate-600 block mb-0.5">対象部員 氏名</label>
                        <input type="text" value={editLogForm.memberName} onChange={(e) => setEditLogForm({ ...editLogForm, memberName: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-2.5 py-1.5 outline-none focus:border-emerald-500" />
                      </div>
                      <div>
                        <label className="text-[10px] font-bold text-slate-600 block mb-0.5">部員メールアドレス</label>
                        <input type="email" value={editLogForm.memberEmail} onChange={(e) => setEditLogForm({ ...editLogForm, memberEmail: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-2.5 py-1.5 outline-none focus:border-emerald-500" />
                      </div>
                      <div>
                        <label className="text-[10px] font-bold text-slate-600 block mb-0.5">部署名</label>
                        <input type="text" value={editLogForm.department} onChange={(e) => setEditLogForm({ ...editLogForm, department: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-2.5 py-1.5 outline-none focus:border-emerald-500" />
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="text-[10px] font-bold text-slate-600 block mb-0.5">面談日</label>
                          <input type="date" value={editLogForm.meetingDate} onChange={(e) => setEditLogForm({ ...editLogForm, meetingDate: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-2 py-1.5 outline-none focus:border-emerald-500" />
                        </div>
                        <div>
                          <label className="text-[10px] font-bold text-slate-600 block mb-0.5">状態・リスク度</label>
                          <select value={editLogForm.riskLevel} onChange={(e) => setEditLogForm({ ...editLogForm, riskLevel: e.target.value as RiskLevel })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-2 py-1.5 outline-none focus:border-emerald-500">
                            <option value="通常">通常</option>
                            <option value="要注意">要注意</option>
                            <option value="高リスク">高リスク</option>
                          </select>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div>
                    <label className="text-[11px] font-bold text-slate-700 block mb-0.5">🔒 部長専用メモ（対象者には非表示）</label>
                    <textarea rows={2} value={editLogForm.privateMemo} onChange={(e) => setEditLogForm({ ...editLogForm, privateMemo: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 outline-none focus:border-slate-500" />
                  </div>
                  <div>
                    <label className="text-[11px] font-bold text-slate-600 block mb-0.5">面談概要</label>
                    <textarea rows={2} value={editLogForm.overview} onChange={(e) => setEditLogForm({ ...editLogForm, overview: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 outline-none focus:border-emerald-500" />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div>
                      <label className="text-[11px] font-bold text-slate-600 block mb-0.5">現状の課題</label>
                      <textarea rows={2} value={editLogForm.issues} onChange={(e) => setEditLogForm({ ...editLogForm, issues: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 outline-none focus:border-emerald-500" />
                    </div>
                    <div>
                      <label className="text-[11px] font-bold text-slate-600 block mb-0.5">背景</label>
                      <textarea rows={2} value={editLogForm.background} onChange={(e) => setEditLogForm({ ...editLogForm, background: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 outline-none focus:border-emerald-500" />
                    </div>
                  </div>
                  <div>
                    <label className="text-[11px] font-bold text-slate-600 block mb-0.5">解決に向けた方向性</label>
                    <textarea rows={2} value={editLogForm.direction} onChange={(e) => setEditLogForm({ ...editLogForm, direction: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 outline-none focus:border-emerald-500" />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div>
                      <label className="text-[11px] font-bold text-slate-700 block mb-0.5">🔒 部長アクション（改行区切り）</label>
                      <textarea rows={2} value={editLogForm.managerActionsText} onChange={(e) => setEditLogForm({ ...editLogForm, managerActionsText: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-2.5 py-1.5 outline-none focus:border-emerald-500" />
                    </div>
                    <div>
                      <label className="text-[11px] font-bold text-blue-800 block mb-0.5">👤 部員アクション（改行区切り）</label>
                      <textarea rows={2} value={editLogForm.memberActionsText} onChange={(e) => setEditLogForm({ ...editLogForm, memberActionsText: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-2.5 py-1.5 outline-none focus:border-emerald-500" />
                    </div>
                  </div>
                  <div>
                    <label className="text-[11px] font-bold text-slate-600 block mb-0.5">🗣️ 会話ログ全文（空にして保存すると全文を削除できます）</label>
                    <textarea rows={3} value={editLogForm.transcript} onChange={(e) => setEditLogForm({ ...editLogForm, transcript: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 outline-none focus:border-emerald-500" />
                  </div>
                  <div>
                    <label className="text-[11px] font-bold text-slate-600 block mb-0.5">元ドキュメントURL</label>
                    <input type="url" value={editLogForm.docUrl} onChange={(e) => setEditLogForm({ ...editLogForm, docUrl: e.target.value })} className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-1.5 outline-none focus:border-emerald-500" />
                  </div>
                  <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                    <button type="button" onClick={() => setIsEditingLog(false)} className="px-4 py-2 rounded-xl border border-slate-300 bg-white text-slate-700 font-bold text-xs">キャンセル</button>
                    <button type="button" disabled={isSavingLogEdit} onClick={() => handleSaveLogEdit(selectedLog)} className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white font-bold text-xs shadow-sm">
                      {isSavingLogEdit ? '更新中...' : '✓ 変更を保存する'}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs md:text-sm">
                  {isManagerViewer && selectedLog.privateMemo && (
                    <div className="bg-slate-900 text-white p-3.5 rounded-xl space-y-1">
                      <span className="text-[11px] font-bold text-amber-300 block">🔒 部長専用メモ（あなたにだけ表示）</span>
                      <p className="text-xs leading-relaxed whitespace-pre-wrap">{selectedLog.privateMemo}</p>
                    </div>
                  )}
                  <div className="space-y-2.5 bg-emerald-50/40 p-3.5 rounded-xl border border-emerald-100">
                    <h4 className="font-bold text-emerald-900 text-xs">🤖 AI要約：面談内容</h4>
                    <p className="text-slate-800 leading-relaxed">{selectedLog.aiSummary?.overview}</p>
                    <div className="text-xs space-y-1.5 text-slate-700 pt-2 border-t border-emerald-100">
                      <p><strong>・現状の課題：</strong>{selectedLog.aiSummary?.issues}</p>
                      <p><strong>・背景：</strong>{selectedLog.aiSummary?.background}</p>
                      <p><strong>・解決に向けた方向性：</strong>{selectedLog.aiSummary?.direction}</p>
                    </div>
                  </div>
                  {isManagerViewer && managerList.length > 0 && (
                    <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-1">
                      <h4 className="font-bold text-slate-900 text-xs">🔒 あなた（部長）のアクション</h4>
                      <ul className="list-disc pl-5 text-xs text-slate-700 space-y-0.5">{managerList.map((a, i) => <li key={i}>{a}</li>)}</ul>
                    </div>
                  )}
                  {isMemberViewer && memberList.length > 0 && (
                    <div className="bg-blue-50/60 border border-blue-200 rounded-xl p-3.5 space-y-1">
                      <h4 className="font-bold text-blue-900 text-xs">🔒 あなたのネクストアクション</h4>
                      <ul className="list-disc pl-5 text-xs text-slate-700 space-y-0.5">{memberList.map((a, i) => <li key={i}>{a}</li>)}</ul>
                    </div>
                  )}
                  {selectedLog.docUrl && (
                    <div className="text-xs">
                      <span className="font-bold text-slate-600">元ドキュメント：</span>
                      <a href={selectedLog.docUrl} target="_blank" rel="noreferrer" className="text-emerald-700 underline break-all">{selectedLog.docUrl}</a>
                    </div>
                  )}
                  {selectedLog.transcript && (
                    <div className="space-y-1.5">
                      <h4 className="font-bold text-slate-800 text-xs">🗣️ 会話ログ</h4>
                      <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-1.5 max-h-60 overflow-y-auto">
                        {selectedLog.transcript.split(/\r?\n/).filter((line) => line.trim()).map((line, idx) => {
                          const parsed = parseTranscriptLine(line, selectedLog.managerName, selectedLog.memberName);
                          return (
                            <div key={idx} className="text-xs leading-relaxed flex items-start gap-2">
                              {parsed.speaker && (
                                <span className={`font-bold px-1.5 py-0.5 rounded shrink-0 text-[10px] ${
                                  parsed.role === 'manager' ? 'bg-emerald-100 text-emerald-800' : parsed.role === 'member' ? 'bg-blue-100 text-blue-800' : 'bg-slate-200 text-slate-700'
                                }`}>{parsed.speaker}</span>
                              )}
                              <span className="text-slate-700">{parsed.body}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {selectedAction && (
        <div onClick={() => setSelectedActionId(null)} className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-50 flex items-center justify-center p-4 text-left">
          <div onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-lg w-full max-h-[85vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 mb-1">
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${selectedAction.owner === '部長' ? 'bg-slate-800 text-white' : 'bg-blue-100 text-blue-700'}`}>🔒 {selectedAction.owner}専用</span>
                  <span className="text-[11px] font-bold bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-full">👤 {selectedAction.memberName}（{selectedAction.department}）</span>
                  <span className="text-[11px] text-slate-400">{formatTimestamp(selectedAction.createdAt)}</span>
                </div>
                <h3 className="text-base font-black text-slate-900">{selectedAction.title}</h3>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button onClick={() => handleDeleteAction(selectedAction)} className="text-xs text-red-500 hover:bg-red-50 font-bold px-2 py-1 rounded-lg">削除</button>
                <button onClick={() => setSelectedActionId(null)} className="w-7 h-7 rounded-full bg-white border border-slate-200 text-slate-500 font-bold text-xs">✕</button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-3.5">
              <p className="text-xs text-slate-700 bg-slate-50 p-3 rounded-xl border border-slate-200/70">{selectedAction.detail}</p>
              <div className="grid grid-cols-2 gap-2.5">
                <div className="border border-slate-200 rounded-xl p-2.5 space-y-1.5">
                  <span className="text-[11px] font-bold text-slate-500 block">ステータス</span>
                  <div className="flex flex-wrap gap-1">
                    {(['未着手', '対応中', '完了'] as const).map((st) => (
                      <button key={st} onClick={() => handleChangeActionStatus(selectedAction, st)} className={`text-xs font-bold px-2.5 py-1 rounded-lg ${selectedAction.status === st ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{st}</button>
                    ))}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-xl p-2.5 space-y-1.5">
                  <span className="text-[11px] font-bold text-slate-500 block">優先度</span>
                  <div className="flex gap-1">
                    {(['通常', '急ぎ'] as const).map((p) => (
                      <button key={p} onClick={() => handleChangeActionPriority(selectedAction, p)} className={`text-xs font-bold px-2.5 py-1 rounded-lg ${selectedAction.priority === p ? (p === '急ぎ' ? 'bg-rose-600 text-white' : 'bg-slate-900 text-white') : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
                        {p === '急ぎ' ? '🔥 急ぎ' : '通常'}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="space-y-2">
                <h4 className="text-xs font-bold text-slate-700">🕒 フォロー履歴（{selectedAction.history?.length || 0}件）</h4>
                {(selectedAction.history || []).map((h) => (
                  <div key={h.id} className="p-2.5 rounded-xl border border-slate-200/80 bg-white text-xs">
                    <div className="flex justify-between text-[10px] text-slate-400 mb-0.5">
                      <span className="font-bold text-slate-700">{h.actorName}</span>
                      <span>{h.createdAtLabel}</span>
                    </div>
                    <p className="text-slate-700 whitespace-pre-wrap">{h.text}</p>
                  </div>
                ))}
              </div>
            </div>

            <div className="p-3.5 bg-slate-50 border-t border-slate-200 flex gap-2">
              <input
                type="text"
                placeholder="進捗メモを入力..."
                value={modalCommentText}
                onChange={(e) => setModalCommentText(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) handleAddActionComment(selectedAction); }}
                className="flex-1 bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-xl px-3 py-2 text-xs outline-none focus:border-emerald-500"
              />
              <button onClick={() => handleAddActionComment(selectedAction)} disabled={isPostingComment || !modalCommentText.trim()} className="bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white font-bold px-4 py-2 rounded-xl text-xs shrink-0">投稿</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
