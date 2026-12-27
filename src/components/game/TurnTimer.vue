<template>
  <div
    class="turn-timer"
    :class="{ hurry: secondsLeft <= 10 }"
    role="timer"
    :aria-label="`${secondsLeft} seconds left in this turn`"
  >
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <circle class="track" cx="50" cy="50" r="44" />
      <circle
        class="remaining"
        cx="50"
        cy="50"
        r="44"
        pathLength="100"
        :stroke-dashoffset="100 - percentLeft"
      />
    </svg>

    <strong>{{ secondsLeft }}</strong>
  </div>
</template>

<script setup>
import { computed, onUnmounted, ref } from "vue";

const TURN_SECONDS = 60;

/* === Time left in an online turn === */
const props = defineProps({
  endsAt: { type: Number, required: true },
});

const now = ref(Date.now());

const interval = setInterval(() => {
  now.value = Date.now();
}, 250);

onUnmounted(() => clearInterval(interval));

const secondsLeft = computed(() => {
  const seconds = Math.ceil((props.endsAt - now.value) / 1000);

  return Math.min(TURN_SECONDS, Math.max(0, seconds));
});

const percentLeft = computed(() => (secondsLeft.value / TURN_SECONDS) * 100);
</script>
