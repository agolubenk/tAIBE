//! Состояние очереди настройками (не документами): автопередача входящих, команда ролей Mac, сессии Mac.

pub mod relay;
pub mod sessions;
pub mod team;

pub const DEFAULT_PRODUCT: &str = "hr-helper";
pub const SESSION_MAX: usize = 1000;
