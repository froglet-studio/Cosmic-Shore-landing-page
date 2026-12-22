# The store's checkout

www.froglet.games/store/ sells 1 Episode Token, 12 Episode Tokens and lifetime access. The pages are part of this site;
the money side is `worker.js`, a Cloudflare Worker with a small database (D1) and a private bucket (R2) for the PC build.
Stripe is the seller of record (**Managed Payments**): it takes the payment, files sales tax and VAT, and sends the receipt.

**Sales are off until two switches are on:** `worker_url` in `_data/store.yml` and `SALES_OPEN = "yes"` in `wrangler.toml`.

## Setting it up

Do the whole list with Stripe's **sandbox** (test) keys first, buy each item with a test card, then repeat steps 1 and 4
with live keys.

1. **Stripe**, in Froglet Inc.'s account:
   - Turn on Managed Payments. Ask Stripe support in writing to approve Episode Tokens: its rules restrict in-game
     currency unless the seller runs the game. Keep the answer.
   - Create three products with tax code `txcd_10201000` (video games, downloaded, permanent rights) and one-time USD
     prices of $2.50, $15 and $49.50. Put the Price IDs in `wrangler.toml`. If the prices include tax, set
     `tax_included: true` in `_data/store.yml` (EU shoppers must be shown a price with tax in it: ask counsel).
2. **Cloudflare**, in this folder:
   ```
   npx wrangler login
   npx wrangler d1 create cosmic-shore-store          (put the id it prints in wrangler.toml)
   npx wrangler d1 execute cosmic-shore-store --remote --file schema.sql
   npx wrangler r2 bucket create cosmic-shore-builds  (leave public access off)
   npx wrangler deploy
   ```
3. **Secrets**, each with `npx wrangler secret put <NAME>`:

   | Name | What |
   |---|---|
   | `STRIPE_SECRET_KEY` | A restricted key: Checkout Sessions write, Prices read |
   | `STRIPE_WEBHOOK_SECRET` | From step 4 |
   | `ORDER_SECRET` | `openssl rand -hex 32`. **Never change it**: codes and order links are made from it |
   | `ADMIN_KEY` | `openssl rand -hex 32`. Opens the private page that makes codes. Give it only to people who may do that |
   | `RESEND_API_KEY` | From resend.com, after adding froglet.games there and its DNS records |
   | `ANALYTICS_SIGNING_SECRET` | `openssl rand -hex 32`, and the same value as `sales_secret` in the analytics server's `config.json` |

4. **Stripe webhook** to `https://<worker>/stripe/webhook`, for `checkout.session.completed`,
   `checkout.session.async_payment_succeeded`, `charge.refunded`, `charge.dispute.created` and `charge.dispute.closed`.
   In the sandbox, check that a refund made in the dashboard really turns the order page off: Managed Payments may report
   refunds differently from an ordinary account.
5. **Upload the PC build** (below), then open `https://<worker>/check`. `ready` must be `true`.
6. Fill the blanks in `_data/store.yml`, run `python3 tools/check_store.py`, set `SALES_OPEN = "yes"`, deploy, and merge.

## Day to day

- **A new PC build.** It must be a normal player build: a Unity "Development Build" keeps test tools in, one of which
  grants free tokens. Zip it, upload it to the bucket under a new name, set `BUILD_KEY` to that name and deploy. Buyers'
  order pages offer it at once. Files over about 300 MB are too big for Wrangler and the dashboard: use `rclone` with an
  R2 API token. A `version` metadata entry on the file is shown to buyers; without one they see the file name.
- **A refund or withdrawal.** It shows on the Froglet Hub's Support page, and
  support@froglet.games gets an email, both with the Stripe payment. Refund it **in full** in the
  Stripe dashboard; the code and download turn off by themselves. Stripe may refund a buyer without asking us if we take
  more than 48 hours to answer.
- **Finding an order** for someone who lost their email:
  `npx wrangler d1 execute cosmic-shore-store --remote --command "SELECT id, tier, status, code FROM orders WHERE email = 'their@email'"`
- **The end of the beta.** Create the launch prices in Stripe, put their IDs in `wrangler.toml`, set `beta: false` in
  `_data/store.yml`, then deploy and merge together. Until both agree the Worker refuses to sell. The prices have to go up
  as promised: a "half the launch price" that never ends is a false discount.
- **When the first episode opens**, change the refund wording in `store/terms.html` with counsel.

## Codes that open the game

Release builds ask for a code at the start and check it with `POST /redeem`. There are three kinds:

- **Buyer:** made with each order. A full refund turns it off.
- **Guest:** made by the team for new testers. Buyer and guest codes work for 3 player accounts each, because reinstalling
  the game can make a new account.
- **Team:** the team's shared password, with no limit. Make a new one and switch the old one off when it leaks.

Guest and team codes are made at **www.froglet.games/store/codes/**, with the `ADMIN_KEY`. This part needs only steps 2
and 3 (`ORDER_SECRET`, `ADMIN_KEY`) and `worker_url`'s twin `codes_url` in `_data/store.yml`: no Stripe, and no sales.
`/check` shows `codes_ready`.

Player accounts are taken at the game's word. That is enough to open the game, but spending tokens on episodes must check
the player's Unity sign-in on the server. Spending tokens is not built yet.

## Tests

`node --test tools/store/worker.test.js` runs every route against an in-memory database, with Stripe, Resend and the analytics server
played by the test. Nothing is sent anywhere. It cannot show how Stripe behaves, so do the sandbox run above as well.
