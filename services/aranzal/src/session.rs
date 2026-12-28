//! Exchange time and the fixed, unlevered IEX observation roster. No clock inference from quotes.
use crate::SECOND;
use chrono::{Datelike, NaiveDate, TimeZone, Weekday};
use chrono_tz::America::New_York;
use std::io;

/// A recording may not straddle an interval the live reader would time out.
pub const MAX_IDLE_NS: u64 = 90 * SECOND;

/// Index zero is a reference. No income, news or live account fields are used.
/// Fixed capture roster. The original feed adds TSLA quotes, giving 29 quote/trade pairs.
pub const STREAM_SYMBOLS: [&str; 14] = [
    "SPY", "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "AVGO", "AMD", "INTC", "CSCO", "JPM",
    "BAC", "CVX",
];

/// Fixed REST research cohort, including the two historical controls.
pub const SYMBOLS: [&str; 16] = [
    "SPY", "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "AVGO", "AMD", "INTC", "CSCO", "JPM",
    "BAC", "WMT", "XOM", "CVX",
];

fn bad(s: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, s)
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Session {
    pub open: u64,
    pub close: u64,
}

impl Session {
    /// The caller supplies the published exchange calendar day and close.
    pub fn new(date: &str, close_hour: u32) -> io::Result<Self> {
        let day = NaiveDate::parse_from_str(date, "%Y-%m-%d").map_err(|_| bad("date"))?;
        if !matches!(close_hour, 13 | 16)
            || !(2012..=2099).contains(&day.year())
            || matches!(day.weekday(), Weekday::Sat | Weekday::Sun)
        {
            return Err(bad("session"));
        }
        if day.to_string() != date {
            return Err(bad("non-canonical trading date"));
        }
        let stamp = |h, m| {
            day.and_hms_opt(h, m, 0)
                .and_then(|v| New_York.from_local_datetime(&v).single())
                .and_then(|v| v.timestamp_nanos_opt())
                .and_then(|v| u64::try_from(v).ok())
                .ok_or_else(|| bad("exchange timestamp"))
        };
        Ok(Self {
            open: stamp(9, 30)?,
            close: stamp(close_hour, 0)?,
        })
    }

    pub fn permits(self, now: u64) -> bool {
        now >= self.open + 360 * SECOND && now < self.close - 300 * SECOND
    }
}

/// Dated NYSE schedule. Exceptional halts still require the stream state.
/// https://ir.theice.com/press/news-details/2025/NYSE-Group-Announces-2026-2027-and-2028-Holiday-and-Early-Closings-Calendar/default.aspx
pub fn regular(date: NaiveDate) -> io::Result<Option<Session>> {
    let day = date.month() * 100 + date.day();
    let holidays: &[u32] = match date.year() {
        2026 => &[101, 119, 216, 403, 525, 619, 703, 907, 1126, 1225],
        2027 => &[101, 118, 215, 326, 531, 618, 705, 906, 1125, 1224],
        2028 => &[117, 221, 414, 529, 619, 704, 904, 1123, 1225],
        _ => return Err(bad("unpublished trading year")),
    };
    if matches!(date.weekday(), Weekday::Sat | Weekday::Sun) || holidays.contains(&day) {
        return Ok(None);
    }
    let short = matches!(
        (date.year(), day),
        (2026, 1127 | 1224) | (2027, 1126) | (2028, 703 | 1124)
    );
    Session::new(&date.to_string(), if short { 13 } else { 16 }).map(Some)
}

pub(crate) fn calibration_close(t: u64) -> bool {
    let Ok(ns) = i64::try_from(t) else {
        return false;
    };
    let local = chrono::DateTime::from_timestamp_nanos(ns).with_timezone(&New_York);
    let d = local.date_naive();
    if d.year() >= 2026 {
        return regular(d).ok().flatten().is_some_and(|s| s.close == t);
    }
    [13, 16]
        .iter()
        .any(|&hour| Session::new(&d.to_string(), hour).is_ok_and(|s| s.close == t))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dst_and_short_session() {
        let winter = Session::new("2019-01-30", 16).unwrap();
        let summer = Session::new("2019-07-30", 16).unwrap();
        let half = Session::new("2019-11-29", 13).unwrap();
        assert_eq!(winter.open / SECOND % 86400, 14 * 3600 + 1800);
        assert_eq!(summer.open / SECOND % 86400, 13 * 3600 + 1800);
        assert_eq!(half.close - half.open, 210 * 60 * SECOND);
        for s in [winter, summer, half] {
            assert!(!s.permits(s.open + 360 * SECOND - 1));
            assert!(s.permits(s.open + 360 * SECOND));
            assert!(s.permits(s.close - 300 * SECOND - 1));
            assert!(!s.permits(s.close - 300 * SECOND));
        }
        assert!(Session::new("2019-02-02", 16).is_err());
    }

    #[test]
    fn published_sessions_are_explicit() {
        let day = |s: &str| regular(NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap());
        for s in [
            "2026-12-25",
            "2026-12-26",
            "2027-03-26",
            "2027-07-05",
            "2028-06-19",
        ] {
            assert!(day(s).unwrap().is_none());
        }
        for s in ["2026-12-24", "2027-11-26", "2028-07-03", "2028-11-24"] {
            let r = day(s).unwrap().unwrap();
            assert_eq!(r.close - r.open, 210 * 60 * SECOND);
        }
        assert_eq!(
            day("2026-12-28").unwrap().unwrap(),
            Session::new("2026-12-28", 16).unwrap()
        );
        assert!(day("2029-01-05").is_err());
    }
}
