# Vue Component Standards

## File Naming

Use kebab-case for new component files:

```
✓ pill-button.vue
✓ toggle-chip.vue
✗ PillButton.vue
✗ pill_button.vue
```

Import them under a PascalCase name: `import PillButton from '@/client/components/common/pill-button.vue'`. A new file in a folder that is PascalCase throughout follows its folder. For those folders and the existing drift, see "Component File Naming" in the `consistency-playbook` skill's `ui-components.md`.

## Component Locations

```
src/
├── common/components/       # Cross-app shared (client + site + widget)
│   ├── Modal.vue            # Pure UI, no app logic
│   └── EmptyState.vue
├── client/
│   └── components/
│       └── common/          # Client-app shared (reused within client)
│           ├── EventImage.vue   # Can have client-specific API calls
│           └── ToggleSwitch.vue
├── site/
│   └── components/
│       └── common/          # Site-app shared (reused within site)
│           └── EventImage.vue   # Site-specific behavior
└── widget/
    └── components/          # Widget-specific components
```

**Two levels of sharing:**

1. **Cross-app shared** (`common/components/`)
   - Used by multiple apps (client, site, widget)
   - Pure UI only — no API calls, no business logic
   - Example: Modal, EmptyState, basic form inputs

2. **App-specific shared** (`*/components/common/`)
   - Reused within one app only
   - Can include app-specific API calls and logic
   - Example: EventImage with client-specific polling

**App-specific variants that extend cross-app**: Import from common/, wrap with additional behavior:
```typescript
// client/components/media/EventImage.vue
import BaseEventImage from '@/common/components/EventImage.vue';
// Add polling logic, error handling specific to authenticated context
```

## Props & Events

Use TypeScript generics with `withDefaults()`:

```typescript
// ✓ Preferred
const props = withDefaults(defineProps<{
  size?: 'small' | 'medium' | 'large';
  disabled?: boolean;
}>(), {
  size: 'medium',
  disabled: false,
});

// ✗ Avoid (unless complex runtime validation needed)
const props = defineProps({
  size: { type: String, default: 'medium' },
});
```

Typed emits:
```typescript
const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void;
  (e: 'close'): void;
}>();
```

## v-model Support

Form input components must implement v-model:

```typescript
const props = defineProps<{
  modelValue: string;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void;
}>();

// Usage
<MyInput v-model="searchText" />
```

Non-form components may use custom events when v-model doesn't fit semantically.

## Flow State

A flow with more than two steps or outcomes holds its position in one typed union, not in several booleans:

```typescript
// ✓ Preferred
type FormState = 'configure' | 'checkout' | 'result';
const formState = ref<FormState>('configure');

// ✗ Avoid: can represent states the flow never reaches
const showCheckout = ref(false);
const isComplete = ref(false);
```

`FundingForm.vue` and `VerifyOwnershipWizard.vue` are the models.

A single request's `loading` or `saving` flag doesn't need a union. Convert an existing component only when it is changing for another reason and its state is part of that change.

## Accessibility Requirements

Cross-app shared components in `common/components/` must meet WCAG AA:

- **Keyboard navigation**: All interactive elements operable via Tab/Enter/Space/Arrow keys
- **ARIA labels**: Use `aria-label` or `aria-labelledby` on controls that are not form fields and have no visible text, such as icon-only buttons. Form fields follow "Form fields" below
- **Focus management**: Visible focus indicators, focus trapping in modals
- **Screen reader support**: Use `sr-only` class for context text (see `accessibility.md`)

Component checklist before moving to common/:
- [ ] Can be operated entirely with keyboard
- [ ] Has appropriate ARIA attributes
- [ ] Focus indicator is visible
- [ ] Tested with screen reader (VoiceOver/NVDA)

See the `frontend-accessibility` skill for patterns.

## Form fields

These rules cover the client app. A form field here is a text, email, URL, password, number, select, date, time or textarea control; checkboxes, radios and file inputs are not covered.

- **Component**: use `src/client/components/common/float-field.vue` for a labelled text, email, URL, select, date, time or textarea field; it has no password or number type. The header of `src/client/assets/style/components/_float-field.scss` lists its `float-field*` classes.
- **Accessible name**: a visible `<label for>` names the field, never a placeholder, `title` or `aria-label`. Two exceptions: a search capsule may use an `sr-only` label that matches its visible text, and auth pages keep their current labelling.
- **Radius**: every field has an 8px radius, from `--pav-border-radius-input` (which reads `--pav-border-radius-md`).
- **Search capsule**: only a standalone search or filter bar is a capsule: a single field with a search icon that is not part of a submitted form. It reads `--pav-border-radius-search`. Its visible "Search…" text and its accessible name match: where that text is the placeholder, add an `sr-only` `<label for>` using the same translation key.
- **Hand-built fields**: build a field with a prefix, suffix, inline button or counter by hand, with a visible label above it and the shared `float-field*` classes.
  - Link help, error and counter text to the control with `aria-describedby`; an error also sets `aria-invalid="true"`.
  - Give each inline icon button its own accessible name.
- **Required**: the caller puts a visible "required" marker in the label text; the component never adds one. The control also carries `required` or `aria-required="true"`.
- **Older mixins**: `form-input-rounded` and `admin-form-input` fold into the component as their forms adopt it. Don't add new uses, and delete each mixin with its last user.
- **Auth pages are exempt**: `src/client/components/logged_out/` and `src/client/assets/style/components/_authentication.scss` keep the capsule and their current labelling until a later decision.

## Reuse Before Build

### During Planning

Before building new UI, check **both** levels for existing components:

1. **Cross-app shared**: Search `common/components/` for generic UI patterns
2. **App-specific shared**: Search `client/components/common/` (or `site/`, `widget/`) for app reusables
3. **Feature components**: Check if a similar component exists that could be extended via props

Include "Identify reusable components" as a task in feature specs.

### When to Extract

**Extract to `common/components/`** (cross-app) when:
- Component is used by **multiple apps** (client + site, or all three)
- Component has **no app-specific logic** — pure UI only
- Example: Modal, ToggleSwitch, EmptyState

**Extract to `*/components/common/`** (app-specific shared) when:
- Component is used in **2+ places within one app**
- Component may have app-specific API calls or logic
- Example: EventImage with client-specific polling

**Keep as page/feature component** when:
- Used in only one place
- Highly coupled to specific page or feature context

### Avoid Duplication

Before creating a new component, ask:
- Does a similar component already exist?
- Can an existing component be extended via props?
- Can I compose existing components instead of building from scratch?

When in doubt, start with composition of existing components.
