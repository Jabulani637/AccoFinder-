Web usage
1) Inline sprite: include sprite.svg once in the page, then
   <svg class="af-icon" aria-hidden="true"><use href="#ic-search"/></svg>
2) Single file: <img src="svg/ic-search.svg" alt=""> (colour fixed to black) or inline the file so it takes currentColor.
Rules: 24 x 24 grid, 2 px stroke, round caps and joins, stroke = currentColor.
Give icon-only buttons an accessible name (aria-label) and a 48 x 48 hit area.
