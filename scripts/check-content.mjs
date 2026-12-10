// Standalone content check: `npm run check-content`.
//
// Runs the archived-article loader standalone. Prints the file, field and
// reason for any problem and exits non-zero; prints a one-line summary per
// article and exits zero when all is well. UMBRA_CONTENT_DIR overrides the
// directory (default: the archived Guide articles).

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadArticles, ContentError } from '../server/content.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = process.env.UMBRA_CONTENT_DIR || path.join(root, 'content', 'archive', 'guide');

try {
  const guide = loadArticles(dir);
  for (const article of guide.articles) {
    console.log(
      `ok  ${article.file}  title="${article.title}" section="${article.section}" ` +
        `type="${article.type}" status="${article.status}" order=${article.order} ` +
        `last_reviewed=${article.lastReviewed} sources=${article.sources.length}`,
    );
  }
  console.log(`check-content: OK, ${guide.articles.length} article(s) in ${dir}`);
} catch (err) {
  if (err instanceof ContentError) {
    console.error(`check-content: INVALID`);
    console.error(`file: ${err.file}`);
    console.error(`field: ${err.field}`);
    console.error(`reason: ${err.reason}`);
  } else {
    console.error(`check-content: INVALID`);
    console.error(`file: ${dir}`);
    console.error(`field: loader`);
    console.error(`reason: ${err && err.message ? err.message : String(err)}`);
  }
  process.exit(1);
}
