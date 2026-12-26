// The small pieces every surface repeats, one drawing each: badge, chip, segmented, field, section label and head, dot, row fill
// and blank state. Buttons are button.js's, menu rows menu-row.js's, key caps palette.js's. Sizes come from tokens.js; why they
// are shared: docs/adr/0022. The caller adds tip() and stop(), as with button().
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { settings } from "herdr";
import { alpha } from "./color.js";
import { button, tint } from "./button.js";
import { TEXT, RADIUS, ROW, BADGE, SEGMENT } from "./tokens.js";

const tagFont = () => /** @type {string} */ (settings()?.font_family ?? "JetBrains Mono");

/** A state's dot. `hollow`: ruled, for the state that is off. */
export const dot = (color, { hollow = false } = {}) => div().size(6).flex_none().rounded_full()
  .when(hollow, (el) => el.border(1).border_color(color)).when(!hollow, (el) => el.bg(color));

/**
 * A tag: `color` on a wash of it, or `ink` where the colour is too dark to read. `ruled` adds its outline, `strong` its weight.
 * @param {any} t @param {string | undefined} id @param {string} text
 * @param {{ size?: keyof typeof BADGE, color?: string, ink?: string, mono?: boolean, ruled?: boolean, strong?: boolean, icon?: string }} [o]
 */
export function badge(t, id, text, { size = "sm", color, ink = color ?? t.dim, mono = false, ruled = false, strong = false, icon } = {}) {
  const s = BADGE[size];
  return h_flex().when(Boolean(id), (el) => el.id(id)).h(s.h).min_w(s.h).px(ruled ? s.px - 1 : s.px).gap(4).flex_none().items_center().justify_center()
    .rounded(RADIUS.sm).whitespace_nowrap().text_size(s.text).text_color(ink).bg(alpha(color ?? t.foreground, color ? "20" : "12"))
    .when(ruled, (el) => el.border(1).border_color(alpha(ink, "66"))).when(mono, (el) => el.font_family(tagFont())).when(strong, (el) => el.font_medium())
    .when(Boolean(icon), (el) => el.child(svg(icon).size(s.icon).flex_none().text_color(ink)))
    .child(text);
}

/**
 * A tag that opens something: 20 high, cut short where it must, its press kept from the row under it.
 * @param {any} t @param {string} id @param {string} text @param {(cx: any) => void} act @param {{ color?: string, mono?: boolean, icon?: string }} [o]
 */
export function chip(t, id, text, act, { color, mono = true, icon } = {}) {
  const s = BADGE.md, ink = color ?? t.muted, wash = color ?? t.foreground;
  return h_flex().id(id).h(s.h).px(s.px).gap(4).max_w_full().overflow_hidden().flex_none().items_center().rounded(RADIUS.sm).text_size(s.text).cursor_pointer()
    .when(mono, (el) => el.font_family(tagFont())).bg(alpha(wash, "12")).text_color(ink).hover((st) => st.bg(alpha(wash, "26")))
    .role("button").accessibility_label(text)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => { cx.stop_propagation(); act(cx); })
    .when(Boolean(icon), (el) => el.child(svg(icon).size(s.icon).flex_none().text_color(ink)))
    .child(div().min_w(0).truncate().child(text));
}

/**
 * One choice of a few, as T3's segmented ToggleGroup. `cellId(key)` names a cell; `wrap` puts a tooltip on one.
 * @param {any} t @param {string} id
 * @param {{ items: { key: string, label: string, count?: number }[], value: string, pick: (key: string, cx: any) => void, cellId: (key: string) => string,
 *   size?: keyof typeof SEGMENT, fill?: boolean, mono?: boolean, disabled?: boolean, wrap?: (cell: any, item: any) => any }} o
 */
export function segmented(t, id, { items, value, pick, cellId, size = "md", fill = false, mono = false, disabled = false, wrap = (cell) => cell }) {
  const s = SEGMENT[size];
  return h_flex().id(id).p(s.pad).gap(s.pad).flex_none().items_center().rounded(size === "md" ? RADIUS.lg : RADIUS.md).bg(tint(t, "chrome", false))
    .when(disabled, (el) => el.opacity(0.64))
    .children(items.map((item) => {
      const on = item.key === value;
      return wrap(h_flex().id(cellId(item.key)).h(s.h).px(s.px).gap(4).min_w(0).items_center().justify_center().rounded(s.radius).text_size(s.text).font_medium()
        .when(fill, (el) => el.flex_1()).when(!fill, (el) => el.flex_none()).when(mono, (el) => el.font_family(tagFont()))
        .text_color(on ? t.foreground : t.dim).when(on, (el) => el.bg(tint(t, "card", true)))
        .when(!on && !disabled, (el) => el.cursor_pointer().hover((st) => st.text_color(t.foreground)))
        .role("tab").aria_selected(on).accessibility_label(item.label)
        .when(!disabled, (el) => el.on_click((_e, cx) => { cx.stop_propagation(); pick(item.key, cx); }))
        .child(div().min_w(0).truncate().child(item.label))
        .when(item.count != null, (el) => el.child(count(t, item.count))), item);
    }));
}

/** A number beside a name. */
export const count = (t, n) => div().flex_none().text_size(TEXT.micro).font_family(tagFont()).text_color(t.dim).child(String(n));

/**
 * A text field's frame, T3's compact input: the caller adds the Input. `icon` leads it.
 * @param {any} t @param {string} id @param {{ icon?: string, focused?: boolean }} [o]
 */
export const field = (t, id, { icon, focused = false } = {}) => h_flex().id(id).h(ROW.md).w_full().px(8).gap(6).items_center().rounded(RADIUS.md)
  .border(1).border_color(focused ? t.accent : "#00000000").bg(focused ? t.background : tint(t, "chrome", false))
  .when(Boolean(icon), (el) => el.child(svg(icon).size(14).flex_none().text_color(focused ? t.foreground : t.dim)));

/** The × that empties a field or puts a notice away. */
export const clearButton = (t, id, icon, label, act) => button(t, id, { icon, label, size: "tiny", surface: "card" }).cursor_pointer()
  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
  .on_click((_e, cx) => { cx.stop_propagation(); act(cx); });

/** What names a group of rows or a paragraph. */
export const sectionLabel = (t, text) => div().flex_none().text_size(TEXT.label).font_medium().text_color(t.dim).child(text);

/**
 * A list's group line, 28 high; `toggle` makes it fold, with `arrow` its chevron; `mark` stands before the title. The caller adds what goes at the end.
 * @param {any} t @param {string | undefined} id @param {string} title @param {{ px?: number, toggle?: (cx: any) => void, arrow?: string, mark?: any }} [o]
 */
export const sectionHead = (t, id, title, { px = 12, toggle, arrow, mark } = {}) => h_flex().when(Boolean(id), (el) => el.id(id)).h(ROW.md).px(px).gap(6).flex_none().items_center()
  .text_size(TEXT.label).font_medium().text_color(t.dim)
  .when(Boolean(toggle), (el) => el.cursor_pointer().hover((st) => st.text_color(t.foreground)).role("button").accessibility_label(title).on_click((_e, cx) => toggle(cx)))
  .when(Boolean(arrow), (el) => el.child(svg(arrow).size(12).flex_none().text_color(t.dim)))
  .when(Boolean(mark), (el) => el.child(mark))
  .child(div().flex_1().min_w(0).truncate().child(title));

/** A row's fill: chosen, else hovered. */
export const rowFill = (t, on, el) => on ? el.bg(tint(t, "chrome", true)) : el.hover((st) => st.bg(tint(t, "chrome", false)));

/**
 * Nothing to show: an icon, a title and why. `inline`: at a list's top rather than the middle of the page. The caller chains an action.
 * @param {any} t @param {string} id @param {{ icon: string, color?: string, title?: string, hint?: string, inline?: boolean }} o
 */
export function blank(t, id, { icon, color, title, hint, inline = false }) {
  return v_flex().id(id).items_center().gap(8).px(24).text_center()
    .when(inline, (el) => el.py(ROW.md)).when(!inline, (el) => el.size_full().py(24).justify_center())
    .child(svg(icon).size(20).flex_none().text_color(color ?? t.dim))
    .when(Boolean(title), (el) => el.child(div().id(`${id}-title`).text_size(TEXT.title).font_medium().child(title)))
    .when(Boolean(hint), (el) => el.child(div().id(`${id}-hint`).text_size(TEXT.body).text_color(t.dim).child(hint)));
}
