## UI accessibility best practices

- **Semantic HTML**: Use appropriate HTML elements (nav, main, button, etc.) that convey meaning to assistive technologies
- **Keyboard Navigation**: Ensure all interactive elements are accessible via keyboard with visible focus indicators
- **Color Contrast**: Maintain sufficient contrast ratios (4.5:1 for normal text) and don't rely solely on color to convey information
- **Alternative Text**: Provide descriptive alt text for images and meaningful labels for all form inputs
- **Screen Reader Testing**: Test and verify that all views are accessible on screen reading devices.
- **ARIA When Needed**: Use ARIA attributes to enhance complex components when semantic HTML isn't sufficient
- **Logical Heading Structure**: Use heading levels (h1-h6) in proper order to create a clear document outline
- **Focus Management**: Manage focus appropriately in dynamic content, modals, and single-page applications

## Target Size

The project bar is WCAG 2.2 AA, SC 2.5.8 Target Size (Minimum): pointer targets of at least 24x24 CSS px. WCAG 2.1 AA has no target-size criterion, so do not read the bar as 2.1.

- **Default floor**: `src/client/assets/style/base/_accessibility.scss` sets `min-block-size` and `min-inline-size` to `var(--pav-touch-target-min)` (44px, the SC 2.5.5 AAA size, kept as a protective default) on `button`, `[role="button"]` and `select`. Checkbox and radio are not floored; a `label` that directly wraps one carries the minimum instead. Links are not floored.
- **Compact opt-out**: a control that is compact on purpose includes the `compact-target` mixin (`src/client/assets/style/mixins/_targets.scss`), which lowers the minimum to `var(--pav-touch-target-compact)` (24px). It also gives a standalone link a 24px target.
- **Why a mixin**: the floor is a `min-*` declaration, which `width`/`height` cannot override at any specificity. Setting a smaller size on a button has no effect; opt out explicitly so the choice is visible in review.

```scss
.icon-button {
  @include compact-target;
}
```

## Screen Reader Only Content

Use the `sr-only` mixin for content that should be read by screen readers but hidden visually.

```scss
// In mixins.scss - define once
@mixin sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
```

### Usage

```vue
<label for="search" class="sr-only">Search events</label>
<input id="search" type="text" placeholder="Search events" />
```

```scss
.sr-only {
  @include sr-only;
}
```

### When to use

- Labels for the inputs listed under "Hidden labels with sr-only" below
- Additional context for icon-only buttons (use `aria-label` instead when possible)
- Skip links that appear only on focus

## Toggle Switch Components

Use `role="switch"` with `aria-checked` for binary toggle controls.

```vue
<button
  type="button"
  role="switch"
  :aria-checked="modelValue"
  :aria-disabled="disabled"
  :disabled="disabled"
  @click="toggle"
  @keydown="handleKeydown"
>
  <span class="toggle-slider" />
</button>
```

### Required attributes

- `role="switch"` — identifies as toggle to screen readers
- `aria-checked` — must reflect current state (`true`/`false`)
- `aria-disabled` — mirror the `disabled` prop for screen readers

### Keyboard support

- **Space/Enter** — toggle the switch
- Focus must be visible (use `:focus` outline)

### Label association

Always associate with a label using `for`/`id`:

```vue
<label :for="id">{{ label }}</label>
<button :id="id" role="switch" ...>
```

## Expandable Controls

Use `aria-expanded` on buttons/triggers that show/hide content.

```vue
<button
  type="button"
  :aria-expanded="isOpen"
  @click="toggle"
>
  <span>{{ buttonText }}</span>
  <svg aria-hidden="true">...</svg>
</button>

<div v-if="isOpen" class="dropdown">
  <!-- expanded content -->
</div>
```

### Required attributes

- `aria-expanded` — must reflect open state (`true`/`false`)
- `aria-label` — only on an icon-only trigger; on a button with visible text it replaces that text, so make the text descriptive instead

### When to add `aria-controls`

- **Simple toggles** — `aria-expanded` alone is sufficient
- **Complex accordions/tabs** — add `aria-controls="region-id"` to link button to controlled region

### Decorative icons

Mark dropdown chevrons and icons as `aria-hidden="true"`:

```vue
<svg aria-hidden="true" class="dropdown-icon">...</svg>
```

## Form Labeling

Every form input must have an accessible name. Form fields in the client app follow "Form fields" in the `frontend-components` skill, which requires a visible label.

### Visible labels (preferred)

Use for every form field unless a case below applies:

```vue
<div class="form-group">
  <label for="event-name">Event Name</label>
  <input id="event-name" type="text" v-model="name" />
</div>
```

### Hidden labels with sr-only

Use only where a visible placeholder stands in for the label: standalone search bars, the site and widget, and the auth pages. Give the label and the placeholder the same text:

```vue
<label for="search" class="sr-only">Search events</label>
<input id="search" type="text" placeholder="Search events" />
```

### aria-label

Use for icon-only buttons, and for table-row and select-all checkboxes with no visible label. Don't use it for form fields as "Form fields" in the `frontend-components` skill defines them:

```vue
<button :aria-label="t('clear_search')">✕</button>
```

### Error states

Render the error into a live region that is **always mounted**, and change only its text (and its visual styling) when an error appears:

```vue
<!-- Stays mounted with no error; only the text and the box change. -->
<div role="alert" :class="{ error: error }">
  {{ error }}
</div>
```

- **Never put `v-if` on the live region.** Screen readers announce changes to a region they are already watching; a region inserted together with its text is not reliably announced, so the first error would be silent. Toggle the content or a class, not the element. `src/client/components/logged_out/error-alert.vue` is the shipped example of a mounted region.
- **Pick one urgency, not two.** `role="alert"` already means `aria-live="assertive"` (plus `aria-atomic="true"`), which suits an error the user must act on. Adding `aria-live="polite"` contradicts the role. For a non-urgent message use `role="status"`, which means `aria-live="polite"`, instead of `role="alert"`.

### Required fields

- Add `required` attribute for native validation
- Consider visual indicator (e.g., asterisk or border) for sighted users

## Expected Screen Reader Announcements

The patterns above produce specific announcement contracts when a real (or virtual) screen reader walks the page. The test helper at [`src/common/test-utils/screen-reader.ts`](../../../src/common/test-utils/screen-reader.ts) drives `@guidepup/virtual-screen-reader` against either a Vitest-mounted component (`screenReader(element)`) or a Playwright page (`pageScreenReader(page)`) and returns the same spoken-phrase log a real SR user would hear. The `accessibility-auditor` agent uses this helper during its per-PR walk-through and surfaces deviations as evidence in its severity reporting.

The contracts below describe what each pattern should announce. Deviations indicate a problem in the underlying HTML/ARIA, not in the test.

| Pattern | Expected announcement |
|---|---|
| `<button>Save</button>` | `Save, button` |
| `<button role="switch" aria-checked="true">…` | `…, switch, on` (and `switch, off` when `aria-checked="false"`) |
| `<button aria-expanded="true">…` | `…, expanded` (and `…, collapsed` when `aria-expanded="false"`) |
| `<label for="id">Name</label><input id="id">` | `Name, edit` |
| `<div role="alert">{{ error }}</div>` (always mounted) | The error text announces when it is set into the already-rendered alert (live region update) |
| `aria-hidden="true"` decorative icon | No announcement (the icon does not appear in the spoken log) |
| `sr-only` label | Announced as part of the associated control's accessible name, never as a standalone phrase |

### When to verify announcements

- The auditor verifies announcements automatically during per-PR review (see `.agents/agents/accessibility-auditor.md` Step 5).
- For load-bearing components, Phase 2 of the screen-reader testing rollout adds a small set of Vitest and Playwright tests using the same helper.
