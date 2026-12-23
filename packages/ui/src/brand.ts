// Drafthold's own mark. Everything else the pages are drawn with is `@aatra/ui`.
import { type Html, trusted } from "@aatra/ui";

/** The Drafthold mark (M17 D2): a D held by Aatra's swoosh, on the brand's dark tile, in both themes. */
const MARK =
  '<defs><linearGradient id="dh-w" x1="0" x2="1"><stop offset="0" stop-color="#E0331C"/><stop offset="1" stop-color="#F2B03D"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="#1F0E10"/><path fill="#FFF6EC" fill-rule="evenodd" d="M17 11H31C44 11 51 19.5 51 32S44 53 31 53H17ZM25 18.5V45.5H31C39 45.5 43 40.5 43 32S39 18.5 31 18.5Z"/><path d="M0.5 99.6C89.9 84.4 252.6 77 335 67.6C261.3 87.4 130.8 109.6 0.5 99.6Z" fill="#1F0E10" stroke="#1F0E10" stroke-width="16" stroke-linejoin="round" transform="translate(5 21.5) scale(.162 .19)"/><path d="M0.5 99.6C89.9 84.4 252.6 77 335 67.6C261.3 87.4 130.8 109.6 0.5 99.6Z" fill="url(#dh-w)" transform="translate(5 21.5) scale(.162 .19)"/>';

/** The mark beside the product's name; decorative, since the name is always next to it. */
export function brandMark(): Html {
  return trusted(
    `<svg class="mark" aria-hidden="true" viewBox="0 0 64 64" width="24" height="24" focusable="false">${MARK}</svg>`,
  );
}

/** The favicon at `/ui/static/favicon.svg`: the same drawing as in the page. */
export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${MARK}</svg>`;
