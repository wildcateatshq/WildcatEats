# NovaDash pricing agent

An AI dispatcher that recommends a delivery fee for one order, within NovaDash's pricing rules, and explains why in a sentence or two.

## Try it

Live page: https://claude.ai/artifact/AwHGA274gaAgWbvbQ1wvwT

Open it while signed in to claude.ai, set up an order and the campus conditions, and press **Ask the agent**. The agent runs on the viewer's own Claude account, so no API key is needed. [agent-page.html](agent-page.html) is a copy of that page's source.

## How it works

1. **Formula** ([../pricing.js](../pricing.js)) works out a starting price:
   - Runner time = walk to the store and to the hall (12 min per mile each way) + prep wait + 20 min for a Cabrini shuttle crossing.
   - Minimum price = runner pay at $10/hour ÷ 0.75, rounded up to $0.25.
   - Surge, starting at 1.00: busy +8%, quiet −7%, few runners +2%, many runners −1.5%, rain +8%, snow/storm/ice +12%, late night +10%; kept between 0.75 and 1.75. Temperature, order size and complexity don't change it.
   - Price = minimum × surge × 1.25, rounded to $0.25, between $2.50 and $12.00.
2. **Agent** ([../aiPricing.js](../aiPricing.js)) decides its own fee from the same conditions, plus the temperature, the order's size and the runner's estimated time. It is **not** shown the formula's price, so the two are independent and can be compared. Only two things are fixed:
   - The runner gets 75% and NovaDash 25%; the agent sets only the fee.
   - The runner must earn at least $10/hour for the order's time.

   Its main job is balancing supply and demand so NovaDash gets a steady flow of orders and income. It judges busy and quiet against the **average for the same hour over the last 6 weeks** (not just last week, so one odd week doesn't throw it off): it raises the fee firmly when orders are well above that average, runners are well below it, or orders are piling up unclaimed, and lowers it, down toward the $10/hour minimum, when orders are well below average and runners are plentiful. In the app, server.js supplies the 6-week order average; runner presence isn't logged historically yet, so the runner average is missing there and the agent leans on the unclaimed-order backlog and claim times instead.

   It is also told that trips to or from Cabrini are an inconvenience worth a bit extra, and that weather (rain, snow and cold) should raise the fee by a good amount, with the amounts left to it. Everything else is its call: which conditions matter, which don't, and by how much. It returns the fee, a short reason, and every factor it weighed with how much that factor moved the fee (for example, "Temperature, 18°F, +8%, a long cold walk").
3. **Checks**: if the agent's fee would pay the runner under $10/hour, or its reply can't be read, or it doesn't answer, the formula's price is used instead.
4. **Blend rule**: if the agent's fee is 33% or more above or below the formula's, the fee charged is the average of the two (never below the $10/hour minimum). Otherwise the agent's fee is charged. The agent isn't told this rule; it's applied to its answer.

## Compare the formula and the agent

With an `ANTHROPIC_API_KEY` in `.env` at the repo root:

```
npm run compare-pricing
```

This prices 11 sample orders with both and prints them side by side with the agent's reasons.
