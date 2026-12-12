<script setup lang="ts">
defineOptions({ name: 'TravelLandscape' })
</script>

<template>
  <svg viewBox="0 0 480 200" aria-hidden="true" focusable="false" fill="none">
    <defs>
      <linearGradient id="trail-haze" x1="0" x2="1" y1=".5" y2=".5">
        <stop stop-color="white" stop-opacity="0" />
        <stop offset=".33" stop-color="white" />
      </linearGradient>
      <mask id="trail-edge">
        <path fill="url(#trail-haze)" d="M0 0h480v200H0z" />
      </mask>
      <g id="trail-pine">
        <path stroke="#225a48" stroke-width="3" d="M0 0v-38" />
        <path fill="#256650" d="M0-54Q-4-34-15-28L-8-30Q-12-21-19-15Q0-9 19-15Q10-22 7-30L15-28Q6-34 0-54Z" />
      </g>
    </defs>
    <g mask="url(#trail-edge)">
      <circle fill="#ffdf8e" cx="337" cy="70" r="53" />
      <path fill="#fff6d8" d="M54 63Q57 56 70 57Q83 31 106 51Q115 48 120 54H139Q157 55 161 63ZM347 53Q353 47 375 47Q386 29 402 41Q417 22 435 41Q453 37 467 53Z" />
      <path fill="#abcfc2" d="M0 128L58 104Q74 96 106 102L151 74Q160 65 183 81L216 107Q234 116 249 101L317 59L365 99L427 63L480 104V200H0Z" />
      <path fill="#fffbdd" d="M287 78L317 59L343 81L323 75L315 80L309 76L302 79L300 75Z" />
      <path fill="#76ad96" d="M0 149Q31 145 77 120Q98 110 132 127Q190 156 270 114L329 89Q343 82 372 108Q390 120 427 85L464 46L480 67V200H0Z" />
      <path fill="#4c907b" d="M0 163Q92 111 163 157L302 145Q343 128 375 130Q409 128 458 88L480 93V200H0Z" />
      <path fill="#fffae0" opacity=".8" d="M214 121h177l-13 4H221ZM23 113H146l-37 3H52Z" />
      <g transform="translate(395,68)">
        <path fill="#d27c4f" d="M-20 18H20V57H-20Z" />
        <path fill="#ffe8b0" d="M-15 36H15V55H-15ZM-14 18H14V30H-14Z" />
        <path stroke="#8d4e39" stroke-width="3" d="M-7 36v21M7 36v21M0 16V29M0 0V-8" />
        <path fill="#214e49" d="M0-3Q-8 14-28 10L-17 20H17L28 10Q10 13 0-3ZM-18 25H18Q29 31 33 27L22 38H-22L-33 27Q-24 31-18 25Z" />
      </g>
      <path fill="#2f7667" d="M272 157Q386 126 404 117Q446 85 480 105V200H260Z" />
      <use href="#trail-pine" x="431" y="138" />
      <use href="#trail-pine" x="465" y="120" />
      <path fill="#9bc98b" d="M0 169C158 133 223 184 332 151Q410 124 480 129V200H0Z" />
      <path fill="#f6dd9a" d="M34 200C126 177 65 167 149 157L198 158C134 161 158 172 189 180C270 193 336 164 469 159L480 200Z" />
      <path stroke="#367869" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="4 7" d="M14 78C79 134 85 10 151 42S107 73 145 36Q168 15 213 28" />
      <g transform="translate(211 26) rotate(-16)">
        <path fill="#f27c4f" d="M0 3L35 0L8 22L9 11Z" /><path fill="#cc5636" d="M9 11L35 0L16 14L8 22Z" />
      </g>
      <ellipse fill="#245d4b" opacity=".18" cx="253" cy="178" rx="92" ry="10" />
      <g stroke="#653e2d" stroke-width="3.3" stroke-linejoin="round" stroke-linecap="round">
        <path fill="#d98234" d="M209 142C149 160 143 99 177 95C213 92 193 130 179 114Q176 131 203 116Z" />
        <path fill="#fff0d0" stroke="none" d="M168 104Q171 95 184 97Q198 101 189 114Q186 118 179 111Z" />
        <path fill="#c47534" d="M232 142L237 171Q257 183 253 165L254 140M284 137L304 164Q327 169 317 153L301 128Z" />
        <path fill="#efa548" d="M213 104Q174 114 194 150L180 165Q174 176 193 178L224 154Q241 160 264 155L264 169Q273 184 288 175L286 147Q314 136 305 105Z" />
        <path fill="#ffefd2" stroke="none" d="M257 154Q293 155 301 129L297 112L278 112L264 142Q245 148 229 147Q235 154 257 154Z" />
        <path fill="#ea5c42" d="M247 89L301 99L279 141L257 119L229 125L241 109L226 107Z" />
        <path fill="#ffb55a" d="M246 68L248 29Q249 20 259 28L278 46Q292 40 309 44L328 29Q338 24 335 40L332 68Q342 78 335 93C324 121 251 121 241 94Q235 81 246 68Z" />
        <path fill="#d57349" stroke="none" d="M253 56L254 35L269 49ZM317 48L329 37L327 58Z" />
        <path fill="#fff0d3" stroke="none" d="M244 79Q257 97 285 84Q294 67 308 78Q322 92 335 81C337 121 239 119 244 79Z" />
        <path stroke="#342720" stroke-width="5" d="M279 70v5M318 68v5" />
        <path fill="#473024" stroke="#473024" d="M294 81Q300 78 306 81Q303 89 300 89Q296 88 294 81Z" />
        <path d="M300 87q-4 10-12 4M300 88q4 9 12 2" stroke-width="2.6" />
        <path stroke="none" fill="#ec8661" d="M263 82a7 3 0 1 0 14 0a7 3 0 1 0-14 0M318 80a6 3 0 1 0 12 0a6 3 0 1 0-12 0" />
        <g transform="rotate(-9 221 116)">
          <rect x="196" y="93" width="53" height="50" rx="12" fill="#467767" />
          <path fill="#75a28a" d="M197 111H248V104Q248 92 234 92H209Q195 92 197 111Z" />
          <rect x="207" y="117" width="32" height="19" rx="5" fill="#a8bd89" />
          <rect x="215" y="106" width="13" height="10" rx="3" fill="#ffd370" />
        </g>
      </g>
      <path fill="#367a54" d="M0 186Q38 158 76 189Q56 165 99 187L119 200H0ZM357 200Q357 181 383 187Q383 153 422 173Q452 151 480 160V200Z" />
      <g fill="#ffde76"><circle cx="382" cy="180" r="4" /><circle cx="396" cy="190" r="3" /><circle cx="414" cy="174" r="3.5" /><circle cx="125" cy="184" r="4" /></g>
    </g>
  </svg>
</template>
