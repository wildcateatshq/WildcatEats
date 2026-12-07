// An AI pricing agent that decides a delivery fee on its own judgment.
//
// It gets the same real conditions the formula (pricing.js) uses, plus the
// temperature, the order's size and the runner's estimated time, but NOT the
// formula's price: the formula is a separate, fixed-math comparison. Only two
// things are fixed for the agent: the runner gets 75% of the fee, and the
// runner must earn at least $10/hour for the order's time. Everything else
// (which conditions matter, and how much) is the agent's call, and it reports
// each factor it weighed and how much that moved the fee.
//
// Safe fallback: no API key, a network failure, an unreadable reply, or a fee
// that would pay the runner under $10/hour all fall back to the formula's
// price. `ai_used` in the result says which one happened.
//
// Blend rule: if the agent's fee is 33% or more above or below the formula's,
// the fee charged is the average of the two (never below the $10/hour
// minimum). The agent isn't told about this; it's applied to its answer.
//
// pricing-agent/agent-page.html runs the same instructions in a browser page.
const pricing = require("./pricing");

const BLEND_GAP = 0.33;

const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";
const MODEL = process.env.PRICING_AI_MODEL || "claude-haiku-4-5-20251001";

const SYSTEM_PROMPT = `You are NovaDash's delivery pricing agent. NovaDash is a student-run food delivery service at Villanova University: students order from campus stores, and other students ("runners") pick the food up and walk it to their hall.

Recommend the delivery fee for one order. You're given what's happening right now: orders in the past hour next to the average for this same hour over the last 6 weeks, runners online next to their 6-week average for this hour, how many orders are waiting unclaimed and how fast orders are getting claimed, the weather and temperature, whether it's late night, the route and how long the runner should take, and the size of the order.

Two things are fixed:
- The runner gets 75% of the fee and NovaDash keeps 25%. You set only the fee.
- The runner must earn at least $10 an hour for the time this order takes (total_time_hours). A fee whose 75% share comes out under $10 an hour won't be used. lowest_fee_for_10_per_hour is that minimum.

Your most important job is balancing supply and demand, so NovaDash gets a steady flow of orders and steady income. Judge busy and quiet against the 6-week averages, never against any single past week.
- When orders are well above their 6-week average, or runners are well below theirs, or orders are piling up unclaimed and slow to get claimed, raise the fee firmly. A higher fee keeps runners going and slows orders down to what the runners online can handle. The bigger the gap, the bigger the increase, and more again when it's busy and short on runners at the same time.
- When orders are well below their 6-week average and there are plenty of runners, lower the fee to bring orders in, down toward lowest_fee_for_10_per_hour if needed. Getting the order placed matters more than a few extra cents on it.
- When orders and runners are both near their usual levels, keep the fee at a normal level.
If a 6-week average is missing (null), judge that side from the other signals you have.

Trips to or from the Cabrini campus mean waiting for and riding the shuttle, so charge a bit extra for that inconvenience; how much is up to you.

Weather matters a lot to a runner walking outside. Rain, snow and cold should each raise the fee by a good amount, more the worse it gets; freezing temperatures on their own call for a clear increase, and bitter cold (around 15°F or below) a big one.

Everything else is your call. Decide which conditions matter for this order, which don't, and by how much. A good fee gets a runner to take the order soon, pays them fairly for what the trip involves, and is something a student will pay.

Respond with ONLY a JSON object, no other text, no markdown fences:
{"price": <fee in dollars>, "factors": [{"factor": "<short name>", "reading": "<what you saw>", "effect_percent": <how much this moved your fee vs the same order at a normal hour, e.g. 6 or -3 or 0>, "why": "<one short sentence>"}], "reasoning": "<1-2 plain-language sentences on what drove this fee>"}
List every condition you looked at, including any you decided don't matter (effect_percent 0).`;

function extractJson(text) {
  const match = String(text || "").match(/\{[\s\S]*\}/);
  if (!match) throw new Error("Model response didn't contain a JSON object");
  return JSON.parse(match[0]);
}

// What the agent sees of demand and supply: now vs the average for this same
// hour over the last 6 weeks (falling back to last week only when no 6-week
// figure was supplied at all, e.g. in compare-pricing.js), plus the backlog.
function agentMarket(input) {
  const od = input.orderData || {}, rd = input.runnerData || {};
  const ordersAvg = od.orders_same_hour_avg_last_6_weeks !== undefined ? od.orders_same_hour_avg_last_6_weeks : od.orders_past_hour_same_day_last_week;
  const runnersAvg = rd.runners_online_avg_same_hour_last_6_weeks !== undefined ? rd.runners_online_avg_same_hour_last_6_weeks : rd.runners_online_avg_same_time_last_week;
  const vs = (now, avg) => (Number(avg) > 0 && Number.isFinite(Number(now)) ? Math.round((Number(now) / Number(avg)) * 100) / 100 : null);
  return {
    order_data: {
      orders_past_hour: od.orders_past_hour ?? null,
      orders_same_hour_avg_last_6_weeks: ordersAvg ?? null,
      orders_vs_6_week_avg: vs(od.orders_past_hour, ordersAvg),
      current_unclaimed_orders: od.current_unclaimed_orders ?? null,
      avg_claim_time_past_hour_minutes: od.avg_claim_time_past_hour_minutes ?? null
    },
    runner_data: {
      runners_online_now: rd.runners_online_now ?? null,
      runners_online_avg_same_hour_last_6_weeks: runnersAvg ?? null,
      runners_vs_6_week_avg: vs(rd.runners_online_now, runnersAvg)
    }
  };
}

// Lowest fee whose 75% share pays $10/hour for this many hours, rounded up to the cent.
function lowestFairFee(totalTimeHours) {
  return Math.ceil(((totalTimeHours * 10) / 0.75) * 100) / 100;
}

// The fee charged: the agent's, or the average of the agent's and the
// formula's when they're 33% or more apart (measured against the formula's).
function blendWithFormula(agentPrice, formulaPrice, totalTimeHours) {
  const gap = formulaPrice > 0 ? Math.abs(agentPrice - formulaPrice) / formulaPrice : 0;
  if (gap < BLEND_GAP) return { charged: agentPrice, gap, blended: false };
  const average = Math.round(((agentPrice + formulaPrice) / 2) * 100) / 100;
  return { charged: Math.max(average, lowestFairFee(totalTimeHours)), gap, blended: true };
}

async function recommendPriceWithAI(input) {
  const formula = pricing.recommendPrice(input);
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return { ...formula, ai_used: false, ai_error: "ANTHROPIC_API_KEY isn't set — used the formula's price." };
  }

  try {
    const { extra_difficulty, ...rest } = input.orderDetails || {};
    const orderDetails = extra_difficulty ? { ...rest, cabrini_shuttle_crossing: true } : rest;
    const userPayload = {
      ...agentMarket(input),
      weather: input.weatherData || {},
      order_details: orderDetails,
      runner_time: {
        total_time_minutes: formula.total_time_estimate_minutes,
        total_time_hours: Math.round(formula.total_time_hours * 1000) / 1000
      },
      lowest_fee_for_10_per_hour: lowestFairFee(formula.total_time_hours)
    };

    const response = await fetch(ANTHROPIC_API_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1000,
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: `Here is the order:\n${JSON.stringify(userPayload)}` }]
      }),
      signal: AbortSignal.timeout(20000)
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`Anthropic API returned ${response.status}${errText ? `: ${errText.slice(0, 200)}` : ""}`);
    }

    const data = await response.json();
    const parsed = extractJson(data?.content?.[0]?.text || "");

    const rawPrice = Number(parsed.price);
    const reasoning = String(parsed.reasoning || "").trim().slice(0, 500);
    const factors = Array.isArray(parsed.factors) ? parsed.factors.slice(0, 12) : [];
    if (!Number.isFinite(rawPrice) || rawPrice <= 0 || rawPrice > 100) throw new Error("Model returned an unusable price");
    if (!reasoning) throw new Error("Model returned no reasoning");

    const price = Math.round(rawPrice * 100) / 100;
    if (pricing.deriveSplit(price, formula.total_time_hours).below_target_hourly) {
      return {
        ...formula,
        ai_used: false,
        ai_error: `Model recommended ${pricing.money(price)}, which would pay the runner under $10/hour — used the formula's price instead.`
      };
    }

    const { charged, gap, blended } = blendWithFormula(price, Number(formula.recommended_price.replace("$", "")), formula.total_time_hours);
    const split = pricing.deriveSplit(charged, formula.total_time_hours);

    return {
      ...formula,
      formula_price: formula.recommended_price,
      agent_price: pricing.money(price),
      price_gap_percent: Math.floor(gap * 100),
      blended,
      recommended_price: pricing.money(charged),
      runner_payout: pricing.money(split.runner_payout),
      platform_fee: pricing.money(split.platform_fee),
      runner_hourly_equivalent: `$${split.runner_hourly_equivalent.toFixed(2)}/hour`,
      below_target_hourly: split.below_target_hourly,
      reasoning,
      factors,
      ai_used: true
    };
  } catch (err) {
    return { ...formula, ai_used: false, ai_error: err.message };
  }
}

module.exports = { recommendPriceWithAI };
