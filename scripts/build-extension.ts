/**
 * Writes `extension/extractor.js` from the bookmarklet's extractor, so the
 * capture extension and the bookmarklet read retailer pages with the same
 * code. Run after any change to `src/lib/capture/bookmarklet.ts`; a test
 * fails while the two differ.
 *
 *   npm run extension:build
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { extensionExtractorScript } from "../src/lib/capture/bookmarklet";

const out = resolve(__dirname, "../extension/extractor.js");
writeFileSync(out, extensionExtractorScript());
console.log(`wrote ${out}`);
