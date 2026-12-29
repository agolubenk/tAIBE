//! События 2FA платформенных администраторов (POST /api/oq/v1/notify): строгая схема, дедупликация,
//! лимит 30/ч на токен, текст владельцу и доставка в его личные Telegram-подписки.
//! Контракт — `infra/ops-console/server/queue/notify.ts`.

pub mod deliver;
pub mod message;
pub mod schema;

pub use deliver::{accept_notify, deliver_with, global_state, CurlSender, NotifyState, TelegramSender};
pub use message::{owner_message, short_ua};
pub use schema::{parse_notify, NotifyBody};
