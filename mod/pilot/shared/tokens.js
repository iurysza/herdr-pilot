// The size scale every surface draws from; docs/internals/t3-tokens.md「尺度」 says what each step is for, and
// check-scale.cjs fails a text size or radius that isn't on it.

/** `micro` counts and tags, `label` section labels and meta, `body` rows and controls, `title` a row's or page's name, `menu` menus and prose, `head` a preview's name. */
export const TEXT = { micro: 10, label: 11, body: 12, title: 13, menu: 14, head: 16 };
/** `sm` what sits in a row (tags, chips, 20px buttons), `md` rows and compact fields, `lg` cards, panels and controls, `xl` dialogs. */
export const RADIUS = { sm: 4, md: 6, lg: 8, xl: 16 };
/** `sm` a list's leaves, `md` its heads and fields, `lg` a details row. */
export const ROW = { sm: 24, md: 28, lg: 32 };
/** A tag is text to read in a row; a chip is one to press, or a tag beside a title. */
export const BADGE = { sm: { h: 16, px: 4, text: TEXT.micro, icon: 10 }, md: { h: 20, px: 6, text: TEXT.label, icon: 12 } };
/** A segmented control's cells: `md` a view's own switch, `sm` a value inside a row. */
export const SEGMENT = { sm: { h: 18, px: 6, text: TEXT.label, pad: 1, radius: RADIUS.sm }, md: { h: 24, px: 8, text: TEXT.body, pad: 2, radius: RADIUS.md } };
/** Titles that stand over a page of their own: a details page, a dialog, an empty Home. */
export const PAGE_TEXT = { page: 18, dialog: 20, hero: 24 };
/** Corners inside another shape, never a control's own: a meter's, a colour swatch's. */
export const INNER = [1, 2];
