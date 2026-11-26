import { computed, ref, type Ref } from 'vue';

/**
 * Two-step row selection for the glossary screens (the pattern of the review
 * screen): the header checkbox picks the page; when the filter matches more rows
 * than the page holds, `offerWhole` is true and `selectWhole()` extends the
 * selection to every row the filter matches. In that mode a bulk action runs on
 * the server against the filter, not against a client-side id list.
 */
export function useRowSelection(rows: Ref<{ id: number }[]>, total: Ref<number>) {
  const ids = ref<Set<number>>(new Set());
  const whole = ref(false);

  const allOnPage = computed(
    () => rows.value.length > 0 && rows.value.every((row) => whole.value || ids.value.has(row.id)),
  );
  /** How many rows an action would touch. */
  const count = computed(() => (whole.value ? total.value : ids.value.size));
  /** The page is fully picked and more rows match the filter than the page shows. */
  const offerWhole = computed(() => allOnPage.value && !whole.value && total.value > rows.value.length);

  function togglePage(): void {
    if (allOnPage.value) {
      clear();
    } else {
      for (const row of rows.value) ids.value.add(row.id);
    }
  }

  function toggle(id: number): void {
    if (whole.value) {
      // Leaving "everything" keeps the page as picked, minus this row.
      whole.value = false;
      ids.value = new Set(rows.value.map((row) => row.id));
    }
    if (ids.value.has(id)) ids.value.delete(id);
    else ids.value.add(id);
  }

  function selectWhole(): void {
    whole.value = true;
  }

  function clear(): void {
    ids.value.clear();
    whole.value = false;
  }

  const isPicked = (id: number): boolean => whole.value || ids.value.has(id);

  return { ids, whole, allOnPage, count, offerWhole, togglePage, toggle, selectWhole, clear, isPicked };
}
