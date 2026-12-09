// Standalone guide-content check: `npm run check-guide`.
//
// Runs the same loader the server uses at startup and on admin reload.
// Prints the file, field and reason for any problem and exits non-zero;
// prints a one-line summary per article and exits zero when all is well.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGuide, GuideError } from '../server/guide.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = process.env.UMBRA_GUIDE_DIR || path.join(root, 'content', 'guide');

try {
  const guide = loadGuide(dir);
  for (const article of guide.articles) {
    console.log(
      `ok  ${article.file}  title="${article.title}" section="${article.section}" ` +
        `type="${article.type}" status="${article.status}" order=${article.order} ` +
        `last_reviewed=${article.lastReviewed} sources=${article.sources.length}`,
    );
  }
  console.log(`check-guide: OK, ${guide.articles.length} article(s) in ${dir}`);
} catch (err) {
  if (err instanceof GuideError) {
    console.error(`check-guide: INVALID`);
    console.error(`file: ${err.file}`);
    console.error(`field: ${err.field}`);
    console.error(`reason: ${err.reason}`);
  } else {
    console.error(`check-guide: INVALID`);
    console.error(`file: ${dir}`);
    console.error(`field: loader`);
    console.error(`reason: ${err && err.message ? err.message : String(err)}`);
  }
  process.exit(1);
}
