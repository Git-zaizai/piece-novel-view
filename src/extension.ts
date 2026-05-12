import * as vscode from 'vscode';
import * as path from 'path';
import * as iconv from 'iconv-lite';
import * as jschardet from 'jschardet';

import { window, OutputChannel } from 'vscode';

class Logger {
  private output: OutputChannel;
  constructor(channelName: string) {
    this.output = window.createOutputChannel(channelName);
  }

  log(message: string) {
    this.output.appendLine(`[INFO] ${message}`);
  }

  error(message: string) {
    this.output.appendLine(`[ERROR] ${message}`);
  }

  show() {
    this.output.show();
  }
}

const logger = new Logger('novelConsoleView');



/**
 * 常见中文网文章节标题匹配规则。
 */
const CHAPTER_TITLE_PATTERN = /^(\s*第[\d零一二三四五六七八九十百千万两〇○]+[\s]*[章节回卷部篇][^\r\n]*)$/;

/**
 * 小说章节结构。
 * title: 章节标题
 * content: 章节正文（不包含标题行）
 */
interface Chapter {
  title: string;
  content: string;
}

/**
 * 阅读状态持久化结构，仅记忆文件与章节索引。
 */
interface PersistedReadingState {
  filePath: string;
  chapterIndex: number;
}

/**
 * 章节树中的每一个节点。
 * 通过 command 绑定点击行为，点击后直接跳转到对应章节。
 */
class ChapterTreeItem extends vscode.TreeItem {
  public readonly chapterIndex: number;

  public constructor(title: string, chapterIndex: number, isCurrent: boolean) {
    super(title, vscode.TreeItemCollapsibleState.None);
    this.chapterIndex = chapterIndex;
    this.contextValue = 'novelChapter';
    this.description = isCurrent ? '当前' : '';
    this.command = {
      command: 'novelConsoleView.openChapter',
      title: '打开章节',
      arguments: [chapterIndex],
    };
  }
}

/**
 * Activity Bar 中章节列表的数据提供器。
 * 只负责展示，不直接处理业务；章节跳转由控制器统一处理。
 */
class ChapterTreeProvider implements vscode.TreeDataProvider<ChapterTreeItem> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<ChapterTreeItem | undefined>();
  public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private chapters: Chapter[] = [];
  private currentIndex = -1;

  public setData(chapters: Chapter[], currentIndex: number): void {
    this.chapters = chapters;
    this.currentIndex = currentIndex;
    this.onDidChangeTreeDataEmitter.fire(undefined);
  }

  public getTreeItem(element: ChapterTreeItem): vscode.TreeItem {
    return element;
  }

  public getChildren(): ChapterTreeItem[] {
    return this.chapters.map((chapter, index) => {
      return new ChapterTreeItem(chapter.title, index, index === this.currentIndex);
    });
  }
}

/**
 * Panel 区域中的阅读视图（Webview）。
 * 该视图只负责界面渲染与按钮事件，不直接操作文件系统。
 */
class NovelReaderViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = 'novelConsoleView-reader';

  private view: vscode.WebviewView | undefined;
  private readonly onPrev: () => void;
  private readonly onNext: () => void;
  private pendingChapter: Chapter | undefined;
  private pendingIndex = -1;
  private pendingTotal = 0;
  private pendingFilePath = '';
  private pendingEncoding = 'utf-8';

  public constructor(onPrev: () => void, onNext: () => void) {
    this.onPrev = onPrev;
    this.onNext = onNext;
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
    };
    webviewView.webview.html = this.getBaseHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((message: { type?: string }) => {
      if (message.type === 'prevChapter') {
        this.onPrev();
      }
      if (message.type === 'nextChapter') {
        this.onNext();
      }
    });

    if (this.pendingChapter || this.pendingIndex >= 0) {
      this.showChapter(
        this.pendingChapter,
        this.pendingIndex,
        this.pendingTotal,
        this.pendingFilePath,
        this.pendingEncoding,
      );
    }
  }

  public showChapter(
    chapter: Chapter | undefined,
    chapterIndex: number,
    total: number,
    filePath: string,
    encoding: string,
  ): void {
    if (!this.view) {
      this.pendingChapter = chapter;
      this.pendingIndex = chapterIndex;
      this.pendingTotal = total;
      this.pendingFilePath = filePath;
      this.pendingEncoding = encoding;
      return;
    }
    this.pendingChapter = undefined;
    this.pendingIndex = -1;
    this.view.webview.postMessage({
      type: 'chapterChanged',
      title: chapter?.title ?? '未加载piece',
      content: chapter?.content ?? '请先通过“piece: 打开本地piece文件”选择一本piece。',
      index: chapter ? chapterIndex + 1 : 0,
      total,
      filePath,
      encoding,
    });
  }

  private getBaseHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src ${webview.cspSource} 'unsafe-inline';`;
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
	<meta charset="UTF-8" />
	<meta http-equiv="Content-Security-Policy" content="${csp}" />
	<meta name="viewport" content="width=device-width, initial-scale=1.0" />
	<title>piece</title>
	<style>
		#content {
			font-size: 16px;
			white-space: pre-wrap;
			word-wrap: break-word;
			margin: 0;
      padding: 0;
		}
	</style>
</head>
<body>
	<div id="meta"></div>
	<p id="title">未加载piece</p>
	<pre id="content">请先通过“piece: 打开本地piece文件”选择一本piece。</pre>
	<div class="button-container">
		<button id="prevBtn">上一章</button>
		<button id="nextBtn">下一章</button>
	</div>
	<script nonce="${nonce}">
		const vscodeApi = acquireVsCodeApi();
		const prevBtn = document.getElementById('prevBtn');
		const nextBtn = document.getElementById('nextBtn');
		const titleEl = document.getElementById('title');
		const contentEl = document.getElementById('content');
		const metaEl = document.getElementById('meta');

		if (prevBtn) {
			prevBtn.addEventListener('click', () => {
				vscodeApi.postMessage({ type: 'prevChapter' });
			});
		}
		if (nextBtn) {
			nextBtn.addEventListener('click', () => {
				vscodeApi.postMessage({ type: 'nextChapter' });
			});
		}

		window.addEventListener('message', (event) => {
			const message = event.data;
			if (message.type !== 'chapterChanged') {
				return;
			}
			titleEl.textContent = message.title;
			contentEl.textContent = message.content;
			metaEl.textContent = \`\${message.filePath || ''}  \${message.index}/\${message.total}  \${message.encoding || ''}\`;
		});
	</script>
</body>
</html>`;
  }
}

/**
 * 核心控制器。
 * 统一维护小说内容、当前章节、视图联动和持久化恢复。
 */
class NovelController {
  private static readonly stateKey = 'novelConsoleView.readingState';

  private chapters: Chapter[] = [];
  private currentChapterIndex = -1;
  private currentFilePath = '';
  private currentEncoding = 'utf-8';

  private readonly context: vscode.ExtensionContext;
  private readonly chapterTreeProvider: ChapterTreeProvider;
  private readonly readerViewProvider: NovelReaderViewProvider;
  private chapterTreeView: vscode.TreeView<ChapterTreeItem> | undefined;

  public constructor(context: vscode.ExtensionContext) {
    this.context = context;
    this.chapterTreeProvider = new ChapterTreeProvider();
    this.readerViewProvider = new NovelReaderViewProvider(
      () => this.goToPreviousChapter(),
      () => this.goToNextChapter(),
    );
  }

  public register(): void {
    this.chapterTreeView = vscode.window.createTreeView('novelConsoleView-chapterList', {
      treeDataProvider: this.chapterTreeProvider,
    });

    this.context.subscriptions.push(
      this.chapterTreeView,
      vscode.window.registerWebviewViewProvider(NovelReaderViewProvider.viewId, this.readerViewProvider),
      vscode.commands.registerCommand('novelConsoleView.openNovel', async () => {
        await this.openNovelFromPicker();
      }),
      vscode.commands.registerCommand('novelConsoleView.prevChapter', async () => {
        await this.goToPreviousChapter();
      }),
      vscode.commands.registerCommand('novelConsoleView.nextChapter', async () => {
        await this.goToNextChapter();
      }),
      vscode.commands.registerCommand('novelConsoleView.openChapter', async (chapterIndex: number) => {
        await this.goToChapter(chapterIndex);
      }),
    );
  }

  public async restoreLastReadingState(): Promise<void> {
    const storedState = this.context.globalState.get<PersistedReadingState>(NovelController.stateKey);
    if (!storedState) {
      this.refreshViews();
      return;
    }

    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(storedState.filePath));
    } catch {
      this.refreshViews();
      return;
    }

    await this.loadNovelFile(storedState.filePath, true);
    if (this.chapters.length === 0) {
      this.refreshViews();
      return;
    }
    const safeIndex = Math.min(Math.max(storedState.chapterIndex, 0), this.chapters.length - 1);
    this.currentChapterIndex = safeIndex;
    this.refreshViews();
  }

  private async openNovelFromPicker(): Promise<void> {
    const selectedFiles = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      openLabel: '打开piece文件',
      filters: {
        文本文件: ['txt', 'md', 'text', 'log'],
        所有文件: ['*'],
      },
    });

    if (!selectedFiles || selectedFiles.length === 0) {
      return;
    }

    this.chapters = [];
    this.currentChapterIndex = -1;
    this.refreshViews();

    const loading = vscode.window.setStatusBarMessage('正在加载小说文件...');
    try {
      await this.loadNovelFile(selectedFiles[0].fsPath);
      await this.goToChapter(0);
    } finally {
      loading.dispose();
    }
  }

  private async loadNovelFile(filePath: string, skipChapterIndexReset: boolean = false): Promise<void> {
    const fileBuffer = await vscode.workspace.fs.readFile(vscode.Uri.file(filePath));
    const encoding = detectEncoding(fileBuffer);
    const content = decodeBuffer(fileBuffer, encoding);
    const chapters = parseChapters(content);

    this.currentFilePath = filePath;
    this.currentEncoding = encoding;
    this.chapters = chapters;
    if (!skipChapterIndexReset) {
      this.currentChapterIndex = chapters.length > 0 ? 0 : -1;
    }
    this.refreshViews();
  }

  private async goToPreviousChapter(): Promise<void> {
    if (this.currentChapterIndex <= 0) {
      vscode.window.showInformationMessage('已经是第一章。');
      return;
    }
    await this.goToChapter(this.currentChapterIndex - 1);
  }

  private async goToNextChapter(): Promise<void> {
    if (this.currentChapterIndex < 0 || this.currentChapterIndex >= this.chapters.length - 1) {
      vscode.window.showInformationMessage('已经是最后一章。');
      return;
    }
    await this.goToChapter(this.currentChapterIndex + 1);
  }

  private async goToChapter(chapterIndex: number): Promise<void> {
    if (chapterIndex < 0 || chapterIndex >= this.chapters.length) {
      return;
    }

    this.currentChapterIndex = chapterIndex;
    this.refreshViews();
    await this.persistReadingState();
  }

  private refreshViews(): void {
    this.chapterTreeProvider.setData(this.chapters, this.currentChapterIndex);
    const chapter = this.currentChapterIndex >= 0 ? this.chapters[this.currentChapterIndex] : undefined;
    this.readerViewProvider.showChapter(
      chapter,
      this.currentChapterIndex,
      this.chapters.length,
      this.currentFilePath,
      this.currentEncoding,
    );
  }

  private async persistReadingState(): Promise<void> {
    if (this.currentFilePath.length === 0 || this.currentChapterIndex < 0) {
      return;
    }
    await this.context.globalState.update(NovelController.stateKey, {
      filePath: this.currentFilePath,
      chapterIndex: this.currentChapterIndex,
    } as PersistedReadingState);
  }
}

/**
 * 编码识别：默认 UTF-8。
 * jschardet 会返回类似 "GB2312" / "windows-1252"，这里做了常见编码映射和容错处理。
 */
function detectEncoding(buffer: Uint8Array): string {
  const detection = jschardet.detect(Buffer.from(buffer));
  const raw = typeof detection.encoding === 'string' ? detection.encoding.toLowerCase() : 'utf-8';
  const confidence = typeof detection.confidence === 'number' ? detection.confidence : 0;

  if (confidence < 0.2) {
    return 'utf-8';
  }
  if (raw === 'ascii') {
    return 'utf-8';
  }
  if (raw === 'gb2312' || raw === 'gbk') {
    return 'gb18030';
  }
  if (raw === 'utf-16le' || raw === 'utf-16be') {
    return raw;
  }
  return raw;
}

/**
 * 按检测结果解码文件内容；如果解码失败，则回退到 UTF-8，保证最小可用。
 */
function decodeBuffer(buffer: Uint8Array, encoding: string): string {
  try {
    if (iconv.encodingExists(encoding)) {
      return iconv.decode(Buffer.from(buffer), encoding);
    }
  } catch {
    // 忽略并回退到 UTF-8。
  }
  return Buffer.from(buffer).toString('utf-8');
}

/**
 * 章节解析：
 * 1. 识别常见“第X章/回/卷/部/篇”标题；
 * 2. 保留标题前内容为“序章”；
 * 3. 无标题时退化为“全文”单章，避免空界面。
 */
function parseChapters(text: string): Chapter[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const chapters: Chapter[] = [];

  let currentTitle = '';
  let currentLines: string[] = [];
  let prefixedLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const isChapterTitle = CHAPTER_TITLE_PATTERN.test(line);
    if (isChapterTitle) {
      if (currentTitle.length > 0) {
        chapters.push({
          title: currentTitle,
          content: currentLines.join('\n').trim(),
        });
      } else if (prefixedLines.join('').trim().length > 0) {
        chapters.push({
          title: '序章',
          content: prefixedLines.join('\n').trim(),
        });
      }
      currentTitle = line;
      currentLines = [];
      prefixedLines = [];
      continue;
    }

    if (currentTitle.length > 0) {
      currentLines.push(rawLine);
    } else {
      prefixedLines.push(rawLine);
    }
  }

  if (currentTitle.length > 0) {
    chapters.push({
      title: currentTitle,
      content: currentLines.join('\n').trim(),
    });
  } else {
    const fullText = normalized.trim();
    if (fullText.length > 0) {
      chapters.push({
        title: '全文',
        content: fullText,
      });
    }
  }

  return chapters;
}

/**
 * 简单 nonce 生成器，用于 Webview CSP。
 */
function getNonce(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/**
 * 扩展激活入口：初始化控制器并尝试恢复上次阅读章节。
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const controller = new NovelController(context);
  controller.register();
  await controller.restoreLastReadingState();

  const extensionName = path.basename(context.extensionPath);
  console.log(`Extension "${extensionName}" activated.`);
}

/**
 * 扩展停用入口。
 */
export function deactivate(): void {}
