<script setup lang="ts">
/**
 * The "open to the public or not" choice, shared by every screen that asks it.
 *
 * The caller supplies the question, because each screen asks a different one,
 * and the classes that make its heading and its options match the sections
 * around them. The option labels and the help line belong to this component.
 */
import { useId } from 'vue';
import { useTranslation } from 'i18next-vue';
import type { EventAudience } from '@/common/model/events';

defineProps<{
  legend: string;
  headingClass: string;
  optionsClass?: string;
}>();

const audience = defineModel<EventAudience>({ required: true });

const { t } = useTranslation('event_editor', { keyPrefix: 'editor' });

const uid = useId();
const radioName = `${uid}-audience`;
const openId = `${uid}-open`;
const notOpenId = `${uid}-not-open`;
const notOpenHelpId = `${uid}-not-open-help`;
</script>

<template>
  <fieldset class="audience-radio-group translatable-form-fields">
    <legend class="audience-radio-group__legend">
      <h2 :class="headingClass">{{ legend }}</h2>
    </legend>

    <div class="audience-radio-group__options" :class="optionsClass">
      <div class="audience-radio-group__option">
        <input :id="openId"
               v-model="audience"
               type="radio"
               class="radio"
               :name="radioName"
               value="open" />
        <label class="audience-radio-group__label" :for="openId">
          {{ t('audience_open_label') }}
        </label>
      </div>

      <!-- The help line stays outside the label, so it describes the radio
           without also becoming part of its accessible name. -->
      <div class="audience-radio-group__option">
        <input :id="notOpenId"
               v-model="audience"
               type="radio"
               class="radio"
               :name="radioName"
               value="not_open"
               :aria-describedby="notOpenHelpId" />
        <span class="audience-radio-group__text">
          <label class="audience-radio-group__label" :for="notOpenId">
            {{ t('audience_not_open_label') }}
          </label>
          <span :id="notOpenHelpId" class="field-help">{{ t('audience_not_open_help') }}</span>
        </span>
      </div>
    </div>
  </fieldset>
</template>

<style scoped>
/*
 * .radio is global; .field-help comes from the shared .translatable-form-fields
 * partial, which is why the root carries that class.
 */
.audience-radio-group {
  border: 0;
  padding: 0;
  margin: 0;
  min-inline-size: 0;
}

/* A legend takes no part in its fieldset's flex gap, so it spaces itself. */
.audience-radio-group__legend {
  padding: 0;
  margin-block-end: var(--pav-space-3);
}

.audience-radio-group__options {
  display: flex;
  flex-direction: column;
  gap: var(--pav-space-md);
}

.audience-radio-group__option {
  display: flex;
  align-items: flex-start;
  gap: var(--pav-space-sm);
}

.audience-radio-group__option .radio {
  flex-shrink: 0;
  /* Nudge the control onto the first line of the label text. */
  margin-block-start: var(--pav-space-0_5);
}

.audience-radio-group__text {
  display: flex;
  flex-direction: column;
  gap: var(--pav-space-xs);
}

.audience-radio-group__label {
  font-size: var(--pav-font-size-sm);
  color: var(--pav-text-primary);
  cursor: pointer;
}
</style>
