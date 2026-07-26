import chokidar from 'chokidar';
import path from 'node:path';

export interface WatcherEvents {
  onNewTranscript(p: { sessionId: string; transcriptPath: string; projectDir: string }): void;
  onTranscriptChange(p: { sessionId: string; transcriptPath: string }): void;
}

export function startWatcher(projectsDir: string, ev: WatcherEvents): { close(): Promise<void> } {
  const watcher = chokidar.watch(projectsDir, {
    ignoreInitial: true, depth: 2, awaitWriteFinish: false,
  });
  const info = (file: string) => ({
    sessionId: path.basename(file, '.jsonl'),
    transcriptPath: file,
    projectDir: path.dirname(file),
  });
  watcher.on('add', f => { if (f.endsWith('.jsonl')) ev.onNewTranscript(info(f)); });
  watcher.on('change', f => { if (f.endsWith('.jsonl')) ev.onTranscriptChange(info(f)); });
  return { close: () => watcher.close() };
}
