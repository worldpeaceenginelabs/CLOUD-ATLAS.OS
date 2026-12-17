<script lang="ts">
  // hexmenu/LocationSelected.svelte
  // -----------------------------------------------------------------------
  // The chosen location: one point or area, or the two points of a route one
  // below the other, joined by a line that carries the distance. It only
  // shows what it is given; the content comes from Location.ts.
  // -----------------------------------------------------------------------
  import type { CardView } from './Location';

  export let cards: CardView[];
  export let distance: string | null = null;
</script>

<div class="selectcard">
  {#each cards as card, i}
    {#if i > 0}
      <span class="rail"><span class="line" /></span>
      <div><span class="ride">{distance}</span></div>
    {/if}
    <span class="rail">
      {#if i > 0}<span class="stub" />{/if}
      <span class="dot" class:drop={i > 0} class:area={card.area} />
      {#if i < cards.length - 1}<span class="line" />{/if}
    </span>
    <div>
      <span class="selected-label">{card.label}</span>
      {#if card.loading}
        <p class="address-loading">Looking up address...</p>
      {:else}
        <p class="address-display">{card.address}</p>
      {/if}
    </div>
  {/each}
</div>

<style>
  .selectcard {
    display: grid;
    grid-template-columns: 10px minmax(0, 1fr);
    column-gap: 12px;
  }

  .rail {
    display: flex;
    flex-direction: column;
    align-items: center;
  }

  .line,
  .stub {
    width: 2px;
    background: rgba(255, 255, 255, 0.25);
  }

  .line {
    flex: 1;
  }

  .stub {
    height: 3px;
  }

  .dot {
    flex: 0 0 10px;
    width: 10px;
    margin: 3px 0;
    border-radius: 50%;
    background: #2ae9c9;
  }

  .dot.drop {
    margin-top: 0;
    border-radius: 2px;
    background: #5b7cff;
  }

  .dot.area {
    box-sizing: border-box;
    height: 10px;
    border-radius: 2px;
    border: 2px solid #2ae9c9;
    background: rgba(42, 233, 201, 0.25);
  }

  .ride {
    display: inline-block;
    margin: 4px 0;
    padding: 3px 10px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.12);
    color: #fff;
    font-size: 0.8rem;
    font-weight: 600;
  }

  .selected-label {
    font-size: 0.72rem;
    font-weight: 600;
    color: rgba(255, 255, 255, 0.45);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .address-display {
    margin: 2px 0 0;
    font-size: 0.85rem;
    color: #fff;
    line-height: 1.4;
  }

  .address-loading {
    margin: 2px 0 0;
    font-size: 0.8rem;
    color: rgba(255, 255, 255, 0.3);
    font-style: italic;
  }
</style>
