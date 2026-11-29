<script setup lang="ts">
import { computed } from 'vue';
import { reveal } from './invisible.ts';

const props = defineProps<{
  value: string;
  /** Markers insert the characters they stand for into the translation. */
  clickable?: boolean;
}>();
const emit = defineEmits<{ insert: [raw: string] }>();
const segments = computed(() => reveal(props.value));

const titleOf = (title: string | undefined): string | undefined =>
  props.clickable ? `Çeviriye eklemek için tıklayın: ${title ?? ''}` : title;
</script>

<template>
  <span class="reveal"
    ><template v-for="(segment, at) in segments" :key="at"
      ><i
        v-if="segment.mark"
        class="ghost"
        :class="{ pickable: clickable }"
        :title="titleOf(segment.title)"
        @mousedown="clickable && $event.preventDefault()"
        @click="clickable && emit('insert', segment.raw ?? '')"
        >{{ segment.text }}</i
      ><template v-else>{{ segment.text }}</template></template
    ></span
  >
</template>
