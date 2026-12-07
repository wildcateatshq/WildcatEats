# NovaDash pricing agent

An AI dispatcher that recommends a delivery fee for one order, within NovaDash's pricing rules, and explains why in a sentence or two.

## Try it

Live page: https://claude.ai/artifact/AwHGA274gaAgWbvbQ1wvwT

Open it while signed in to claude.ai, set up an order and the campus conditions, and press **Ask the agent**. The agent runs on the viewer's own Claude account, so no API key is needed. [agent-page.html](agent-page.html) is a copy of that page's source.

## How it works

1. **Formula** ([../pricing.js](../pricing.js)) works out a starting price:
   - Runner time = walk to the store and to the hall (12 min per mile each way) + prep wait + 20 min for a Cabrini shuttle crossing.
   - Minimum price = runner pay at $10/hour ÷ 0.75, rounded up to $0.25.
   - Surge, starting at 1.00: busy +8%, quiet −7%, few runners +2%, many runners −1.5%, rain +8%, snow/storm/ice +12%, late night +10%; kept between 0.75 and 1.75. Order size and complexity don't change it.
   - Price = minimum × surge × 1.25, rounded to $0.25, between $2.50 and $12.00.
2. **Agent** ([../aiPricing.js](../aiPricing.js)) gets the same conditions plus the formula's price and reasoning, and recommends a fee. Its instructions:
   - The runner gets 75% and NovaDash 25%; the agent sets only the price.
   - The runner must earn at least $10/hour; the fee stays between $2.50 and $12.00, rounded to $0.25.
   - Order difficulty has no weight, and runner supply counts half as much as demand, weather and time of day.
   - Within those rules it uses judgment on how conditions combine, using the formula's price as a starting point, not an answer key.
3. **Checks**: a fee outside the bounds is pulled back in and rounded. If the agent's fee would pay the runner under $10/hour, or its reply can't be read, or it doesn't answer, the formula's price is used instead.

## Compare the formula and the agent

With an `ANTHROPIC_API_KEY` in `.env` at the repo root:

```
npm run compare-pricing
```

This prices 11 sample orders with both and prints them side by side with the agent's reasons.
