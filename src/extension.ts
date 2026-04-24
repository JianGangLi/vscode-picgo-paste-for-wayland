import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { exec, spawn } from 'child_process';
import * as http from 'http';

const PICGO_SERVER_URL = 'http://127.0.0.1:36677';
let outputChannel: vscode.OutputChannel | undefined;

const MIME_TYPES: Record<string, string> = {
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'png': 'image/png',
    'gif': 'image/gif',
    'webp': 'image/webp',
    'svg': 'image/svg+xml',
    'bmp': 'image/bmp',
    'ico': 'image/x-icon',
    'pdf': 'application/pdf',
    'zip': 'application/zip',
    'tar': 'application/x-tar',
    'gz': 'application/gzip',
    'json': 'application/json',
    'xml': 'application/xml',
    'html': 'text/html',
    'css': 'text/css',
    'js': 'application/javascript',
    'txt': 'text/plain',
    'md': 'text/markdown',
    'doc': 'application/msword',
    'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'xls': 'application/vnd.ms-excel',
    'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'ppt': 'application/vnd.ms-powerpoint',
    'pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'mp3': 'audio/mpeg',
    'mp4': 'video/mp4',
    'wav': 'audio/wav',
    'avi': 'video/x-msvideo',
    'mov': 'video/quicktime',
    'wasm': 'application/wasm'
};

function getMimeType(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase().replace('.', '');
    return MIME_TYPES[ext] || 'application/octet-stream';
}

function getPathResolutionBases(referenceDocument?: vscode.TextDocument): string[] {
    const bases: string[] = [];

    if (referenceDocument?.uri.scheme === 'file') {
        bases.push(path.dirname(referenceDocument.uri.fsPath));
    }

    const workspaceFolder = referenceDocument
        ? vscode.workspace.getWorkspaceFolder(referenceDocument.uri)
        : undefined;

    if (workspaceFolder) {
        bases.push(workspaceFolder.uri.fsPath);
    }

    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        bases.push(folder.uri.fsPath);
    }

    return Array.from(new Set(bases));
}

function resolveExistingLocalPath(candidate: string, referenceDocument?: vscode.TextDocument): string | null {
    let normalized = candidate.trim();
    if (!normalized) {
        return null;
    }

    if (normalized.toLowerCase() === 'copy' || normalized.toLowerCase() === 'cut' || normalized.startsWith('#')) {
        return null;
    }

    const markdownMatch = normalized.match(/^!?\[[^\]]*\]\((.+)\)$/);
    if (markdownMatch) {
        normalized = markdownMatch[1].trim();
    }

    if (normalized.startsWith('<') && normalized.endsWith('>')) {
        normalized = normalized.slice(1, -1).trim();
    }

    if (
        (normalized.startsWith('"') && normalized.endsWith('"')) ||
        (normalized.startsWith('\'') && normalized.endsWith('\''))
    ) {
        normalized = normalized.slice(1, -1).trim();
    }

    if (!normalized) {
        return null;
    }

    if (normalized.startsWith('file://')) {
        try {
            const filePath = vscode.Uri.parse(normalized).fsPath;
            return fs.existsSync(filePath) ? filePath : null;
        } catch (error) {
            console.error('Failed to parse file URI from clipboard:', normalized, error);
            return null;
        }
    }

    if (/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(normalized)) {
        return null;
    }

    if (normalized.startsWith('~/')) {
        normalized = path.join(os.homedir(), normalized.slice(2));
    }

    if (path.isAbsolute(normalized)) {
        return fs.existsSync(normalized) ? normalized : null;
    }

    for (const baseDir of getPathResolutionBases(referenceDocument)) {
        const resolvedPath = path.resolve(baseDir, normalized);
        if (fs.existsSync(resolvedPath)) {
            return resolvedPath;
        }
    }

    return null;
}

function extractLocalFilePath(text: string, referenceDocument?: vscode.TextDocument): string | null {
    const rawText = text.trim();
    if (!rawText) {
        return null;
    }

    const directMatch = resolveExistingLocalPath(rawText, referenceDocument);
    if (directMatch) {
        return directMatch;
    }

    for (const line of rawText.split(/\r?\n/)) {
        const resolvedPath = resolveExistingLocalPath(line, referenceDocument);
        if (resolvedPath) {
            return resolvedPath;
        }
    }

    return null;
}

interface PicGoConfig {
    picgoPath: string;
    autoUploadOnPaste: boolean;
    useDesktopClient: boolean;
}

interface CommandResult {
    stdout: Buffer;
    stderr: Buffer;
    exitCode: number | null;
    error?: Error;
}

function getOutputChannel(): vscode.OutputChannel {
    if (!outputChannel) {
        outputChannel = vscode.window.createOutputChannel('PicGo Paste');
    }

    return outputChannel;
}

function logToOutput(message: string, details?: unknown) {
    const renderedDetails = details === undefined
        ? ''
        : typeof details === 'string'
            ? ` ${details}`
            : ` ${JSON.stringify(details)}`;
    const line = `[${new Date().toISOString()}] ${message}${renderedDetails}`;
    getOutputChannel().appendLine(line);
    console.log(line);
}

function createTempClipboardFilePath(extension: string): string {
    const normalizedExtension = extension.startsWith('.') ? extension : `.${extension}`;
    return path.join(os.tmpdir(), `vscode_picgo_${Date.now()}${normalizedExtension}`);
}

async function runCommand(command: string, args: string[]): Promise<CommandResult> {
    return new Promise((resolve) => {
        const child = spawn(command, args);
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let settled = false;

        child.stdout.on('data', (chunk: Buffer) => {
            stdoutChunks.push(Buffer.from(chunk));
        });

        child.stderr.on('data', (chunk: Buffer) => {
            stderrChunks.push(Buffer.from(chunk));
        });

        child.on('error', (error) => {
            if (settled) {
                return;
            }

            settled = true;
            resolve({
                stdout: Buffer.concat(stdoutChunks),
                stderr: Buffer.concat(stderrChunks),
                exitCode: null,
                error
            });
        });

        child.on('close', (exitCode) => {
            if (settled) {
                return;
            }

            settled = true;
            resolve({
                stdout: Buffer.concat(stdoutChunks),
                stderr: Buffer.concat(stderrChunks),
                exitCode
            });
        });
    });
}

async function readCommandText(command: string, args: string[]): Promise<string | null> {
    const result = await runCommand(command, args);
    if (result.error || result.exitCode !== 0 || result.stdout.length === 0) {
        return null;
    }

    return result.stdout.toString('utf8');
}

async function readCommandBuffer(command: string, args: string[]): Promise<Buffer | null> {
    const result = await runCommand(command, args);
    if (result.error || result.exitCode !== 0 || result.stdout.length === 0) {
        return null;
    }

    return result.stdout;
}

async function getWaylandClipboardTypes(): Promise<string[]> {
    const output = await readCommandText('wl-paste', ['--list-types']);
    if (!output) {
        logToOutput('[PicGo] wl-paste --list-types returned no output');
        return [];
    }

    return output
        .split(/\r?\n/)
        .map(type => type.trim())
        .filter(Boolean);
}

function orderWaylandClipboardTypes(types: string[], kind: 'text' | 'image'): string[] {
    const uniqueTypes = Array.from(new Set(types));
    const ordered: string[] = [];

    const priorities = kind === 'image'
        ? [
            (type: string) => type === 'image/png',
            (type: string) => type === 'image/jpeg',
            (type: string) => type === 'image/webp',
            (type: string) => type.startsWith('image/')
        ]
        : [
            (type: string) => type === 'text/uri-list',
            (type: string) => type === 'x-special/gnome-copied-files',
            (type: string) => type.startsWith('text/plain'),
            (type: string) => type.startsWith('text/')
        ];

    for (const matches of priorities) {
        for (const type of uniqueTypes) {
            if (!ordered.includes(type) && matches(type)) {
                ordered.push(type);
            }
        }
    }

    for (const type of uniqueTypes) {
        if (!ordered.includes(type)) {
            ordered.push(type);
        }
    }

    return ordered;
}

function getConfig(): PicGoConfig {
    const config = vscode.workspace.getConfiguration('picgo-paste');
    return {
        picgoPath: config.get<string>('picgoPath', 'picgo'),
        autoUploadOnPaste: config.get<boolean>('autoUploadOnPaste', true),
        useDesktopClient: config.get<boolean>('useDesktopClient', true)
    };
}

async function checkPicGoServerRunning(): Promise<boolean> {
    return new Promise((resolve) => {
        const req = http.get(PICGO_SERVER_URL + '/', (res) => {
            resolve(res.statusCode !== undefined);
        });
        req.on('error', () => resolve(false));
        req.setTimeout(1000, () => {
            req.destroy();
            resolve(false);
        });
    });
}

async function uploadToPicGoServer(filePath: string): Promise<string | null> {
    return new Promise((resolve) => {
        const fileName = path.basename(filePath);
        const mimeType = getMimeType(filePath);

        const boundary = '----PicGoUploadBoundary' + Date.now();
        
        const header = Buffer.from(
            `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="files"; filename="${fileName}"\r\n` +
            `Content-Type: ${mimeType}\r\n\r\n`
        );
        
        const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
        
        const fileBuffer = fs.readFileSync(filePath);
        const body = Buffer.concat([header, fileBuffer, footer]);

        const options = {
            hostname: '127.0.0.1',
            port: 36677,
            path: '/upload',
            method: 'POST',
            headers: {
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': body.length
            }
        };

        const req = http.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    const result = JSON.parse(data);
                    if (result.success) {
                        if (Array.isArray(result.result) && result.result[0]) {
                            resolve(result.result[0]);
                        } else if (Array.isArray(result.data) && result.data[0]) {
                            resolve(result.data[0].url || result.data[0]);
                        } else if (result.imgUrl) {
                            resolve(result.imgUrl);
                        } else if (result.url) {
                            resolve(result.url);
                        } else {
                            console.error('PicGo server response unknown:', result);
                            resolve(null);
                        }
                    } else {
                        console.error('PicGo upload failed:', result);
                        resolve(null);
                    }
                } catch (e) {
                    console.error('Failed to parse PicGo server response:', data);
                    resolve(null);
                }
            });
        });

        req.on('error', (err) => {
            console.error('PicGo server request error:', err.message);
            resolve(null);
        });

        req.write(body);
        req.end();
    });
}

async function uploadWithPicGoCLI(imagePath: string): Promise<string | null> {
    const config = getConfig();
    const picgoPath = config.picgoPath;

    return new Promise((resolve) => {
        const picgo = spawn(picgoPath, ['upload', imagePath]);
        
        let stdout = '';
        let stderr = '';

        picgo.stdout.on('data', (data) => {
            stdout += data.toString();
        });

        picgo.stderr.on('data', (data) => {
            stderr += data.toString();
        });

        picgo.on('close', (code) => {
            if (code === 0) {
                const urlMatch = stdout.match(/https?:\/\/[^\s\\]\n]+/);
                if (urlMatch) {
                    resolve(urlMatch[0].trim());
                } else {
                    const trimmedOutput = stdout.trim();
                    if (trimmedOutput.startsWith('http')) {
                        resolve(trimmedOutput.split('\n')[0].trim());
                    } else {
                        console.log('PicGo output:', stdout);
                        resolve(null);
                    }
                }
            } else {
                console.error('PicGo error:', stderr);
                resolve(null);
            }
        });

        picgo.on('error', (err) => {
            console.error('Failed to start PicGo CLI:', err);
            resolve(null);
        });
    });
}

async function uploadFile(filePath: string): Promise<string | null> {
    const config = getConfig();
    logToOutput('[PicGo] uploadFile called', {
        filePath,
        useDesktopClient: config.useDesktopClient
    });
    
    if (config.useDesktopClient) {
        const serverRunning = await checkPicGoServerRunning();
        logToOutput('[PicGo] server running', serverRunning);
        if (serverRunning) {
            const url = await uploadToPicGoServer(filePath);
            logToOutput('[PicGo] server result', url);
            if (url) return url;
        }
    }
    
    const cliResult = await uploadWithPicGoCLI(filePath);
    logToOutput('[PicGo] CLI result', cliResult);
    return cliResult;
}

async function readClipboardCommandOutput(command: string): Promise<string | null> {
    return new Promise((resolve) => {
        exec(command, { maxBuffer: 10 * 1024 * 1024 }, (error, stdout) => {
            if (error || !stdout) {
                resolve(null);
                return;
            }

            resolve(stdout);
        });
    });
}

async function getClipboardFilePath(referenceDocument?: vscode.TextDocument): Promise<string | null> {
    if (process.platform === 'darwin') {
        const clipboardText = await readClipboardCommandOutput(`osascript -e 'get the clipboard as string'`);
        return clipboardText ? extractLocalFilePath(clipboardText, referenceDocument) : null;
    }

    if (process.platform === 'win32') {
        const clipboardText = await readClipboardCommandOutput(`powershell -command "[System.Windows.Forms.Clipboard]::GetText()"`);
        return clipboardText ? extractLocalFilePath(clipboardText, referenceDocument) : null;
    }

    const waylandTypes = orderWaylandClipboardTypes(await getWaylandClipboardTypes(), 'text');
    logToOutput('[PicGo] Wayland text clipboard types', waylandTypes);
    const fallbackTypes = [
        'text/uri-list',
        'x-special/gnome-copied-files',
        'text/plain;charset=utf-8',
        'text/plain'
    ];

    for (const mimeType of Array.from(new Set([...waylandTypes, ...fallbackTypes]))) {
        const clipboardText = await readCommandText('wl-paste', ['--no-newline', '--type', mimeType]);
        if (!clipboardText) {
            continue;
        }

        logToOutput('[PicGo] Wayland clipboard text sample', {
            mimeType,
            preview: clipboardText.slice(0, 200)
        });

        const filePath = extractLocalFilePath(clipboardText, referenceDocument);
        if (filePath) {
            logToOutput('[PicGo] Resolved Wayland clipboard file path', { mimeType, filePath });
            return filePath;
        }
    }

    const clipboardReaders = [
        `xclip -selection clipboard -t text/uri-list -o 2>/dev/null`,
        `xclip -selection clipboard -t x-special/gnome-copied-files -o 2>/dev/null`,
        `xclip -selection clipboard -o 2>/dev/null`
    ];

    for (const command of clipboardReaders) {
        const clipboardText = await readClipboardCommandOutput(command);
        if (!clipboardText) {
            continue;
        }

        const filePath = extractLocalFilePath(clipboardText, referenceDocument);
        if (filePath) {
            logToOutput('[PicGo] Resolved X11 clipboard file path', filePath);
            return filePath;
        }
    }

    logToOutput('[PicGo] Clipboard did not contain a resolvable local file path');
    return null;
}

async function saveClipboardImageToFile(): Promise<string | null> {
    logToOutput('[PicGo] saveClipboardImageToFile called');

    return new Promise((resolve) => {
        if (process.platform === 'darwin') {
            const tempFilePath = createTempClipboardFilePath('.png');
            const script = `
                set theFile to POSIX file "${tempFilePath}"
                try
                    set imageData to the clipboard as «class PNGf»
                    set fileRef to open for access theFile with write permission
                    write imageData to fileRef
                    close access fileRef
                    return "success"
                on error
                    try
                        close access theFile
                    end try
                    return "no image"
                end try
            `;
            
            exec(`osascript -e '${script}'`, (error, stdout) => {
                if (error || stdout.trim() !== 'success') {
                    resolve(null);
                } else {
                    resolve(tempFilePath);
                }
            });
        } else if (process.platform === 'win32') {
            const tempFilePath = createTempClipboardFilePath('.png');
            const script = `
                Add-Type -AssemblyName System.Windows.Forms
                $img = [System.Windows.Forms.Clipboard]::GetImage()
                if ($img -ne $null) {
                    $img.Save('${tempFilePath.replace(/\\/g, '\\\\')}')
                    Write-Output "success"
                } else {
                    Write-Output "no image"
                }
            `;
            
            exec(`powershell -command "${script}"`, (error, stdout) => {
                if (error || stdout.trim() !== 'success') {
                    resolve(null);
                } else {
                    resolve(tempFilePath);
                }
            });
        } else {
            void (async () => {
                const imageMimeTypes = [
                    { mimeType: 'image/png', extension: '.png' },
                    { mimeType: 'image/jpeg', extension: '.jpg' },
                    { mimeType: 'image/webp', extension: '.webp' },
                    { mimeType: 'image/gif', extension: '.gif' },
                    { mimeType: 'image/bmp', extension: '.bmp' }
                ];

                const availableTypes = orderWaylandClipboardTypes(await getWaylandClipboardTypes(), 'image');
                logToOutput('[PicGo] Wayland image clipboard types', availableTypes);

                for (const candidate of imageMimeTypes) {
                    if (availableTypes.length > 0 && !availableTypes.includes(candidate.mimeType)) {
                        continue;
                    }

                    const imageBuffer = await readCommandBuffer('wl-paste', ['--type', candidate.mimeType]);
                    if (!imageBuffer) {
                        continue;
                    }

                    const tempFilePath = createTempClipboardFilePath(candidate.extension);
                    fs.writeFileSync(tempFilePath, imageBuffer);
                    logToOutput('[PicGo] Saved Wayland clipboard image', {
                        mimeType: candidate.mimeType,
                        tempFilePath,
                        bytes: imageBuffer.length
                    });
                    resolve(tempFilePath);
                    return;
                }

                logToOutput('[PicGo] No Wayland image data, trying xclip image fallback');
                tryXclipImage();
            })();
        }

        function tryXclipImage() {
            const tempFilePath = createTempClipboardFilePath('.png');
            exec(`xclip -selection clipboard -t image/png -o > "${tempFilePath}"`, (xerr) => {
                logToOutput('[PicGo] xclip result', xerr ? String(xerr) : 'ok');
                if (xerr) {
                    resolve(null);
                    return;
                }
                fs.stat(tempFilePath, (statErr, stats) => {
                    logToOutput('[PicGo] xclip file stats', {
                        statErr: statErr ? String(statErr) : null,
                        size: stats ? stats.size : 0
                    });
                    if (statErr || stats.size === 0) {
                        resolve(null);
                    } else {
                        resolve(tempFilePath);
                    }
                });
            });
        }
    });
}

async function saveDataTransferFileToFile(
    dataTransfer: vscode.DataTransfer,
    referenceDocument?: vscode.TextDocument
): Promise<string | null> {
    logToOutput('[PicGo] saveDataTransferFileToFile: checking items');
    for (const [mimeType, item] of dataTransfer) {
        logToOutput('[PicGo] DataTransfer mimeType', mimeType);
        if (
            mimeType === 'files' ||
            mimeType.startsWith('image/') ||
            mimeType.startsWith('application/') ||
            mimeType.startsWith('text/')
        ) {
            try {
                const file = item.asFile();
                if (file) {
                    logToOutput('[PicGo] DataTransfer got file', file.name);
                    const data = await file.data();
                    logToOutput('[PicGo] DataTransfer file size', data ? data.byteLength : 'null');
                    if (data && data.byteLength > 0) {
                        const name = file.name || `file_${Date.now()}`;
                        const tempDir = os.tmpdir();
                        const tempFileName = `vscode_picgo_${Date.now()}_${name}`;
                        const tempFilePath = path.join(tempDir, tempFileName);
                        
                        fs.writeFileSync(tempFilePath, Buffer.from(data));
                        logToOutput('[PicGo] DataTransfer saved temp file', tempFilePath);
                        return tempFilePath;
                    }
                }
            } catch (e) {
                console.error('Failed to read file from DataTransfer:', e);
            }
        }

        if (mimeType === 'text/uri-list' || mimeType === 'x-special/gnome-copied-files' || mimeType.startsWith('text/')) {
            try {
                const data = await item.asString();
                if (data) {
                    logToOutput('[PicGo] DataTransfer text sample', {
                        mimeType,
                        preview: data.slice(0, 200)
                    });
                    const filePath = extractLocalFilePath(data, referenceDocument);
                    if (filePath) {
                        logToOutput('[PicGo] DataTransfer resolved file path', filePath);
                        return filePath;
                    }
                }
            } catch (e) {
                console.error('Failed to read uri-list from DataTransfer:', e);
            }
        }
    }
    
    return null;
}

async function insertMarkdownLink(editor: vscode.TextEditor, fileUrl: string, originalPath?: string) {
    const selection = editor.selection;
    const selectedText = editor.document.getText(selection);
    
    const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.bmp', '.ico'];
    const isImage = originalPath 
        ? IMAGE_EXTS.some(ext => originalPath.toLowerCase().endsWith(ext))
        : fileUrl.match(/\.(jpg|jpeg|png|gif|webp|svg|bmp|ico)(\?|$)/i) !== null;
    
    let markdown: string;
    if (isImage) {
        const altText = selectedText || 'image';
        markdown = `![${altText}](${fileUrl})`;
    } else {
        const fileName = originalPath ? path.basename(originalPath) : 'file';
        const text = selectedText || fileName;
        markdown = `[${text}](${fileUrl})`;
    }

    await editor.edit((editBuilder) => {
        if (selection.isEmpty) {
            editBuilder.insert(selection.active, markdown);
        } else {
            editBuilder.replace(selection, markdown);
        }
    });
}

/**
 * 上传剪贴板图片的主函数（手动触发）
 */
async function uploadClipboardImage() {
    const editor = vscode.window.activeTextEditor;
    
    if (!editor) {
        vscode.window.showWarningMessage('No active editor found');
        return;
    }

    if (editor.document.languageId !== 'markdown') {
        vscode.window.showWarningMessage('PicGo Paste only works in Markdown files');
        return;
    }

    await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: 'Uploading...',
            cancellable: false
        },
        async () => {
            try {
                logToOutput('[PicGo] === Ctrl+Alt+V triggered ===');
                let tempImagePath = await saveClipboardImageToFile();
                logToOutput('[PicGo] Step 1 result', tempImagePath);
                
                if (tempImagePath) {
                    logToOutput('[PicGo] Step 2: Upload image');
                    vscode.window.showInformationMessage(`Detected: ${tempImagePath}`);
                    const imageUrl = await uploadFile(tempImagePath);
                    try { fs.unlinkSync(tempImagePath); } catch (e) {}
                    
                    if (imageUrl) {
                        await insertMarkdownLink(editor, imageUrl, tempImagePath);
                        vscode.window.showInformationMessage('Image uploaded successfully!');
                        return;
                    } else {
                        vscode.window.showErrorMessage('Failed to upload image. Please check PicGo configuration.');
                        return;
                    }
                }
                
                logToOutput('[PicGo] Step 3: Get clipboard file path');
                const filePath = await getClipboardFilePath(editor.document);
                logToOutput('[PicGo] Step 3 result', filePath);
                if (!filePath) {
                    getOutputChannel().show(true);
                    vscode.window.showWarningMessage('No image or valid file path in clipboard. See Output > PicGo Paste for details.');
                    return;
                }

                logToOutput('[PicGo] Step 4: Upload file');
                const fileUrl = await uploadFile(filePath);
                
                if (fileUrl) {
                    await insertMarkdownLink(editor, fileUrl, filePath);
                    vscode.window.showInformationMessage('File uploaded successfully!');
                } else {
                    vscode.window.showErrorMessage('Failed to upload file. Please check PicGo configuration.');
                }
                
            } catch (error) {
                getOutputChannel().show(true);
                vscode.window.showErrorMessage(`Error: ${error}`);
            }
        }
    );
}

class PicgoPasteEditProvider implements vscode.DocumentPasteEditProvider {
    
    private static readonly kind = vscode.DocumentDropOrPasteEditKind.Empty.append('picgo', 'upload');

    async provideDocumentPasteEdits(
        document: vscode.TextDocument,
        ranges: readonly vscode.Range[],
        dataTransfer: vscode.DataTransfer,
        context: vscode.DocumentPasteEditContext,
        token: vscode.CancellationToken
    ): Promise<vscode.DocumentPasteEdit[] | undefined> {
        
        const config = getConfig();
        
        if (!config.autoUploadOnPaste) {
            return undefined;
        }

        if (token.isCancellationRequested) {
            return undefined;
        }

        let tempImagePath = await saveDataTransferFileToFile(dataTransfer, document);
        
        if (!tempImagePath) {
            tempImagePath = await saveClipboardImageToFile();
        }

        if (!tempImagePath) {
            tempImagePath = await getClipboardFilePath(document);
        }

        if (!tempImagePath) {
            return undefined;
        }

        const isTempFile = tempImagePath.startsWith(os.tmpdir()) && tempImagePath.includes('vscode_picgo');
        
        const imageUrl = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: 'Uploading to PicGo...',
                cancellable: false
            },
            async () => {
                const result = await uploadFile(tempImagePath!);
                
                if (isTempFile) {
                    try {
                        fs.unlinkSync(tempImagePath!);
                    } catch (e) {
                    }
                }

                return result;
            }
        );

        if (!imageUrl) {
            vscode.window.showErrorMessage('Failed to upload with PicGo');
            return undefined;
        }

        const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.bmp', '.ico'];
        const isImage = IMAGE_EXTS.some(ext => tempImagePath!.toLowerCase().endsWith(ext));
        
        let markdown: string;
        if (isImage) {
            markdown = `![image](${imageUrl})`;
        } else {
            markdown = `[${path.basename(tempImagePath!)}](${imageUrl})`;
        }
        
        const pasteEdit = new vscode.DocumentPasteEdit(
            markdown,
            'Upload with PicGo',
            PicgoPasteEditProvider.kind
        );
        
        vscode.window.showInformationMessage('Image uploaded successfully!');
        
        return [pasteEdit];
    }
}

/**
 * 扩展激活时调用
 */
export function activate(context: vscode.ExtensionContext) {
    outputChannel = vscode.window.createOutputChannel('PicGo Paste');
    context.subscriptions.push(outputChannel);
    logToOutput('PicGo Paste extension is now active!');

    // 注册手动上传命令 (Cmd+Alt+V)
    const uploadCommand = vscode.commands.registerCommand(
        'picgo-paste.uploadFromClipboard',
        uploadClipboardImage
    );
    context.subscriptions.push(uploadCommand);

    // 注册 DocumentPasteEditProvider
    // 这是 VSCode 官方的粘贴拦截 API，当粘贴图片时会自动触发
    const selector: vscode.DocumentSelector = { language: 'markdown' };
    
    const pasteProvider = vscode.languages.registerDocumentPasteEditProvider(
        selector,
        new PicgoPasteEditProvider(),
        {
            providedPasteEditKinds: [
                vscode.DocumentDropOrPasteEditKind.Empty.append('picgo', 'upload')
            ],
            pasteMimeTypes: [
                'files',
                'text/uri-list',
                'x-special/gnome-copied-files',
                'image/*',
                'image/png',
                'image/jpeg',
                'image/gif',
                'image/webp'
            ]
        }
    );
    context.subscriptions.push(pasteProvider);

    logToOutput('PicGo Paste: DocumentPasteEditProvider registered for Markdown files');
}

/**
 * 扩展停用时调用
 */
export function deactivate() {}
