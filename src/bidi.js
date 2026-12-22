// Keeps mixed Arabic/English lines reading right-to-left.
//
// Text boxes pick a line's direction from its first letter (or are fixed left-to-right).
// "So شوف، أنا الـ animation عجبني كتير" starts with a Latin letter, so it is laid out
// left-to-right and the Arabic reads flipped. For lines that are mostly Arabic we add:
//   U+200F RIGHT-TO-LEFT MARK   makes the line's first "letter" right-to-left (auto-direction boxes)
//   U+202B ... U+202C           right-to-left embedding, for boxes that are fixed left-to-right
// Both are invisible. English words inside the line then sit where they were spoken.
const ARABIC = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/g;
const LATIN = /[A-Za-z]/g;

const RLM = "‏";
const RLE = "‫";
const PDF = "‬";

function isMostlyArabic(line) {
  const ar = (line.match(ARABIC) || []).length;
  const lat = (line.match(LATIN) || []).length;
  return ar > 0 && ar >= lat;
}

function applyBidi(text) {
  return text
    .split("\n")
    .map((line) => (line.trim() && isMostlyArabic(line) ? RLM + RLE + line + PDF : line))
    .join("\n");
}

module.exports = { applyBidi, isMostlyArabic };
