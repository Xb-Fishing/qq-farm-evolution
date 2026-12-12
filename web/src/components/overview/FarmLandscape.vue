<script setup lang="ts">
defineProps<{ ranch?: boolean }>()
</script>

<template>
  <svg class="landscape" :class="{ ranch }" viewBox="0 0 430 200" fill="none" aria-hidden="true" focusable="false" preserveAspectRatio="xMaxYMax meet">
    <circle cx="309" cy="64" r="46" fill="#ffe7a0" opacity=".46" />
    <circle cx="309" cy="64" r="33" fill="#ffcd75" />
    <path d="M114 67q0-8 10-7c4-21 37-21 42-2 11-4 22 1 23 9Zm224-28q1-8 12-7c4-18 28-17 33 0q12-3 14 7Z" fill="#fff" opacity=".86" />
    <path d="M215 47q7-3 10 4 2-7 9-8m-33-7q4-3 7 1 1-6 6-6m39 30q5-2 8 3 1-5 6-6" stroke="#4b796d" stroke-width="2" stroke-linecap="round" />
    <path d="M0 146C70 131 142 92 176 92c63 0 75 18 123 10 48-7 70-35 131-26v124H0Z" fill="#b9d9b6" />
    <path d="M26 152q94-41 157-42c99-1 111 38 247-21v111H26Z" fill="#83b695" />
    <path d="M54 172Q231 87 430 129v71H54Z" fill="#b1cf68" />
    <g stroke="#779a55" stroke-width="1.6" opacity=".72">
      <path d="M180 139q74-27 142-16m-167 26q81-28 144-22m-140 29q82-26 156-25" />
    </g>
    <g v-for="(pos, i) in [[188, 123, 0.65], [203, 117, 0.48], [268, 121, 0.58], [280, 125, 0.46], [384, 132, 0.9], [410, 134, 1.3]]" :key="i" :transform="`translate(${pos[0]} ${pos[1]}) scale(${pos[2]})`">
      <path d="M0-65c-7 0-16 35-16 45 0 14 32 15 32-1S7-65 0-65" :fill="i % 2 ? '#3d8561' : '#256655'" />
      <path d="M0-65v55q-19 0-16-15c2-13 10-40 16-40" fill="#72ab64" opacity=".54" />
      <path d="M0 0v-35m0 18 8-10m-8 4-7-10" stroke="#345947" stroke-width="3" stroke-linecap="round" />
    </g>
    <g v-if="!ranch" transform="translate(222 82)">
      <path d="M-8 0h16l6 42h-28Z" fill="#fff6d9" />
      <path d="M2 0h6l6 42H3Z" fill="#e8cba0" />
      <path d="M-12 3 0-13 12 3Z" fill="#bd5344" />
      <path d="M-4 42v-8a4 4 0 0 1 8 0v8m-6-28h4v6h-4z" fill="#644337" />
      <g transform="rotate(32)">
        <g v-for="angle in [0, 90, 180, 270]" :key="angle" :transform="`rotate(${angle})`">
          <path d="M0-10h6l3-24H0Z" fill="#fffbf1" stroke="#c19d71" />
          <path d="M0 0v-35" stroke="#795441" stroke-width="2" />
        </g>
      </g>
      <circle r="4" fill="#5d4741" />
    </g>
    <path d="M0 180q68-33 191-38c97-5 148-23 239-16v74H0Z" fill="#e8c466" />
    <path d="M135 200q79-55 202-65-85 12-159 65m62 0q64-52 114-63-35 15-83 63M75 200q87-46 189-55-90 14-159 55" fill="#f8dc8b" />
    <g transform="translate(328 112)">
      <path d="M-40 27 8 17l49 7-34 8Z" fill="#658343" opacity=".45" />
      <path d="M-30-14-26-29l16-11 20 11 7 15v40h-47Z" fill="#d9654a" />
      <path d="M16-14h35v37l-35 3Z" fill="#a84636" />
      <path d="m-11-42 36-1 20 10 11 21H15l-9-17Z" fill="#345654" />
      <path d="m-33-11 7-18 15-13L7-30l9 18h39" stroke="#fff2ce" stroke-width="4" stroke-linejoin="round" />
      <path d="M-20 26V0H5v26Zm7-48h10v10h-10z" fill="#884234" stroke="#ffe9bd" stroke-width="3" />
      <path d="m-19 1 23 24M4 1l-23 24M-7 1v25" stroke="#ffe9bd" stroke-width="2" />
      <path d="M23-4h7v9h-7zm14 0h7v9h-7z" fill="#ffce7e" />
    </g>
    <path d="M287 200q63-73 143-69v69Z" fill="#8eaf4b" />
    <path d="M336 200q29-43 94-49v49Z" fill="#679446" />
    <path d="M301 200q29-25 21-37-2-7-11-12-6-6 9-13-25 4-15 15 22 17-46 47" fill="#faeac3" />
    <path d="M0 140q132-18 249 60H0Z" fill="#74a54f" />
    <path d="M11 169q132-26 199 31H11Z" fill="#467c4d" />
    <g stroke="#fff3cf" stroke-linecap="round" stroke-linejoin="round">
      <path d="m346 169 89-29m-89 39 89-28" stroke-width="4" />
      <path d="M354 180v-19m20 12v-20m21 14v-22m22 15v-22" stroke-width="6" />
    </g>
    <g v-if="ranch" transform="translate(232 133)">
      <path d="M-29-26q-15 2-11 22m14-7v18m10-18v18m26-19V7m10-19V7" stroke="#564338" stroke-linecap="round" stroke-width="5" />
      <rect x="-33" y="-32" width="56" height="27" rx="12" fill="#fff9e8" />
      <path d="M-28-30q22-6 16 8t-16 0Zm24 24q9-19 18-9v7q-6 4-18 2" fill="#503d33" />
      <path d="M17-31q-12-9-16-3 2 9 12 8m16-5q13-9 16-3-2 9-11 8" fill="#694636" />
      <rect x="11" y="-38" width="25" height="27" rx="12" fill="#fff9e8" />
      <rect x="11" y="-24" width="25" height="13" rx="7" fill="#f5b392" />
      <path d="M18-29h.1m10 0h.1M19-18h.1m9 0h.1" stroke="#4e342f" stroke-width="3" stroke-linecap="round" />
    </g>
    <path d="M352 200q-3-17 19-13 5-22 19-12 7-20 22-11 5-16 18-12v48Z" fill="#28634b" />
    <g fill="#ffdc81">
      <circle v-for="(point, i) of [[376, 189], [393, 181], [413, 175], [152, 182], [171, 189], [194, 181], [213, 193]]" :key="i" :cx="point[0]" :cy="point[1]" r="2.5" />
    </g>
  </svg>
</template>

<style scoped>
.landscape {
  pointer-events: none;
  position: absolute;
  right: 0;
  bottom: 0;
  width: 68%;
  height: 100%;
  mask-image: linear-gradient(90deg, transparent 4%, rgb(0 0 0 / 12%) 37%, #000 65%);
}
.dark .landscape {
  filter: brightness(0.78) saturate(0.86);
}
</style>
