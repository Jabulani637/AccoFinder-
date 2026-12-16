# Testing the live site — every URL, in the order a person would use them

Measured 2026-12-14 at 20:56Z against `https://*.accofinder.com`. All nine public hosts answered, every
`http://` address 301-redirects to its `https://` form, and TLS 1.0/1.1 is refused on each one. Use this page
as a click-through script: each step hands you the session the next step needs, because one login at
`account.accofinder.com` sets a `.accofinder.com` cookie that every desk reads.

## 1. Sign in first

| URL | What it is |
| --- | --- |
| https://account.accofinder.com/register | Create an account (email + code) |
| https://account.accofinder.com/verify | Where the code screen sends you |
| https://account.accofinder.com/login | The single front door for every role |
| https://account.accofinder.com/forgot-password | Request a reset |
| https://account.accofinder.com/reset | Finish a reset |

The code on `register` arrives by email, and the sender is still `debokoanej@gmail.com` until Brevo's DKIM
values are published (§15 item 1), so check spam if a code is slow. Codes live `CF_OTP_TTL_MINUTES` minutes and
can be re-sent once per `CF_OTP_RESEND_WINDOW_SECONDS`.

After a successful sign-in the account service sends you to **your own role's desk** — the `ROLE_LANDING` table
on the login page, verified live:

| Role | Lands on |
| --- | --- |
| seeker | https://www.accofinder.com |
| landlord | https://portal.accofinder.com |
| provider | https://provider.accofinder.com |
| staff / admin | https://staff.accofinder.com |
| manager / housekeeper / agency | https://ops.accofinder.com |

## 2. Seeker — the public mart

| URL | What it is |
| --- | --- |
| https://www.accofinder.com/ | Home |
| https://www.accofinder.com/search | Search |
| https://www.accofinder.com/search/latest | Newest listings |
| https://www.accofinder.com/listing/1 | A listing page — **404s today, on purpose**: id 1 does not exist yet, and the route answers with the styled "This listing is no longer published" page. Swap in a real id once the seed rows are in |
| https://www.accofinder.com/property/1 | The property behind a listing — same caveat |
| https://www.accofinder.com/listing/1/apply | Apply — needs a verified sign-in |
| https://www.accofinder.com/listing/1/offer | Make an offer |
| https://www.accofinder.com/listing/1/message | Message the landlord (opens chat) |
| https://www.accofinder.com/listing/1/report | Report a listing |
| https://www.accofinder.com/offers | Your offers |
| https://www.accofinder.com/applications | Your applications |
| https://www.accofinder.com/compare | Compare shortlisted listings |

Data APIs the pages call: https://www.accofinder.com/api/listings ·
https://www.accofinder.com/api/taxonomy · https://www.accofinder.com/api/me

## 3. Landlord — the portal

| URL | What it is |
| --- | --- |
| https://portal.accofinder.com/ | Portal home |
| https://portal.accofinder.com/properties | Your properties |
| https://portal.accofinder.com/properties/new | Add a property |
| https://portal.accofinder.com/listings | Your listings |
| https://portal.accofinder.com/listings/new | Publish a listing |
| https://portal.accofinder.com/listings/1/photos | Photo upload |
| https://portal.accofinder.com/availability | Calendar |
| https://portal.accofinder.com/applications | Incoming applications |
| https://portal.accofinder.com/negotiations | Offers and counter-offers |
| https://portal.accofinder.com/rent | Rent and statements |
| https://portal.accofinder.com/maintenance | Maintenance requests |
| https://portal.accofinder.com/support | Support tickets |

## 4. The other desks

| URL | Role |
| --- | --- |
| https://provider.accofinder.com/ | Service provider home |
| https://provider.accofinder.com/directory | Provider directory |
| https://provider.accofinder.com/jobs | Assigned jobs |
| https://staff.accofinder.com/ | Platform staff console |
| https://staff.accofinder.com/accommodations/new | Staff-side accommodation intake |
| https://ops.accofinder.com/ | Accommodation operations desk |
| https://ops.accofinder.com/agencies | Agency list |
| https://ops.accofinder.com/agencies/leads | Agency leads |
| https://ops.accofinder.com/admin/agencies | Agency administration |
| https://chat.accofinder.com/ | Messaging UI (Python service) |
| https://notify.accofinder.com/ | Notification console |
| https://pay.accofinder.com/ | Payments desk |

`maps` has no public URL on purpose — web and portal call it server-side at
`https://acco-maps-588.azurewebsites.net`, and its geocoding endpoints answer 403 to anyone without the
internal token.

## 5. Health, if something looks wrong

| URL | Expected |
| --- | --- |
| https://acco-web-588.azurewebsites.net/api/health | `{"status":"ok","service":"web"…}` |
| https://acco-account-588.azurewebsites.net/api/health | `{"status":"ok","service":"account","database":"ok"}` |
| https://acco-portal-588.azurewebsites.net/api/health | `{"status":"ok","service":"portal"}` |
| https://acco-staff-588.azurewebsites.net/api/health | `"ok":true` with `db.reachable:true` |
| https://acco-provider-588.azurewebsites.net/api/health | `{"status":"ok","service":"provider"…}` |
| https://acco-ops-588.azurewebsites.net/api/health | `"ok":true` with `db.reachable:true` |
| https://acco-chat-588.azurewebsites.net/api/health | `{"status":"ok","service":"chat"…}` |
| https://acco-notify-588.azurewebsites.net/api/health | `{"status":"ok","service":"notify","mail":"smtp","sms":"console"}` |
| https://acco-pay-588.azurewebsites.net/api/health | `{"status":"ok","service":"payments","gateway":"stub","live":false}` |
| https://acco-maps-588.azurewebsites.net/api/health | `{"ok":true,"service":"maps","configured":true…}` |

## 6. What will not work yet, and why

1. **The database has no content.** `GET /api/listings` returns `total: 0` and `GET /api/taxonomy` returns
   `count: 0`, so the mart, search and every detail page render empty, and there is nothing to apply for. The
   fix is loading `db/seeds/taxonomy.sql`, `db/seeds/landlord.sql` and `db/seeds/provider.sql` into the
   deployed cluster through `tools/db-apply.js --allow-remote`. It writes rows into the live database, so it is
   a go/no-go decision, not a background task.
2. **Payment is a stub.** `CF_GATEWAY=auto` with no `CF_PAYSTACK_SECRET_KEY`, so `pay` reports
   `"gateway":"stub","live":false` and a checkout is fabricated rather than charged. Needs the three Paystack
   keys plus the two dashboard URLs, which are `https://pay.accofinder.com/pay/return` and
   `https://pay.accofinder.com/api/webhooks/paystack` (both routes are live and answer 302 / 400 today).
3. **No SMS codes.** `CF_SMS_TRANSPORT=console` and `CF_MFA_SMS_ENABLED=false` — a code by text is not a path
   anyone can take. Email works, which is why registration is testable now.
4. **No social sign-in.** `CF_SOCIAL_LOGIN_PROVIDERS` is unset and the provider route refuses every
   (`AuthService.php:707`), so Google/Microsoft buttons are not wired and nothing needs registering with an
   identity provider.
5. **Sender reputation is still Gmail's.** Mail is authenticated through Brevo's Gmail sender until the three
   Brevo signing values are published for `accofinder.com`, so a code email can land in spam.
