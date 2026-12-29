/**
 * What is dragged over the window, for whoever shows the timeline (D12).
 * One question at a time per app: an answer can take 20 s, so a view that
 * went and came back takes over the one still waiting (two would both get
 * the same drop, and the old one would throw it away).
 */
import type { ImportCommands, ImportDrops } from './audioImport';

type Listener = (news: ImportDrops) => void;

const feeds = new WeakMap<
  ImportCommands,
  { listener: Listener | null; asking: boolean }
>();

export function listenDrops(
  commands: ImportCommands,
  listener: Listener,
): () => void {
  let feed = feeds.get(commands);
  if (!feed) {
    feed = { listener: null, asking: false };
    feeds.set(commands, feed);
  }
  const mine = feed;
  mine.listener = listener;
  const ask = async () => {
    mine.asking = true;
    let after: number | null = null;
    while (mine.listener) {
      try {
        const news: ImportDrops = await commands.drops(after);
        after = news.seq;
        if (mine.listener) mine.listener(news);
        else if (news.dropped) await commands.discard(news.dropped.batch.batch);
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    mine.asking = false;
  };
  if (!mine.asking) void ask();
  return () => {
    if (mine.listener === listener) mine.listener = null;
  };
}
