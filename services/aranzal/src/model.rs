//! Pressure and response. No ticker, absolute clock or target-derived feature.
use crate::{
    SECOND,
    features::Features,
    grid::Grid,
    ledger::{costs, entry_size},
    panel::Cross,
    session::{Session, calibration_close},
};
use serde::Deserialize;

pub const DIM: usize = 64;
pub const NAMES: [&str; DIM] = [
    "spread_bps",
    "queue_imbalance",
    "microprice_bps",
    "ofi",
    "trade_pressure",
    "ret_1s_bps",
    "ret_10s_bps",
    "spy_1s_bps",
    "spy_10s_bps",
    "residual_1s_bps",
    "residual_10s_bps",
    "volatility_bps",
    "bid_replenishment",
    "vs_vwap_bps",
    "range_bps",
    "messages_1s",
    "trade_shares_10s",
    "quote_age_ns",
    "bid_size",
    "ask_size",
    "peers",
    "breadth_10s",
    "peer_ofi",
    "peer_10s_bps",
    "peer_60s_bps",
    "stock_10s_bps",
    "panel_spy_10s_bps",
    "stock_60s_bps",
    "spy_60s_bps",
    "lag_10s_bps",
    "lag_60s_bps",
    "acceleration_bps",
    "stock_300s_bps",
    "spy_300s_bps",
    "peer_300s_bps",
    "lag_300s_bps",
    "breadth_300s",
    "peer_mad_300s_bps",
    "relative_300s_z",
    "volume_ratio_60s",
    "vs_vwap_60s_bps",
    "vs_vwap_300s_bps",
    "trade_pressure_60s",
    "sign_persistence_60s",
    "shares_60s",
    "shares_300s",
    "directional_prints_60s",
    "hurdle_bps",
    "requested_dollars",
    "bid_fraction",
    "burst",
    "absolute_burst",
    "burst_z",
    "burst_ofi",
    "burst_refill",
    "lag_ofi",
    "lag_refill",
    "burst_vwap",
    "relative_ofi",
    "burst_return",
    "pressure_change",
    "burst_pressure",
    "z_refill",
    "recovery_to_cost",
];

impl Features {
    fn inputs(self) -> [f64; 20] {
        [
            self.spread_bps,
            self.queue_imbalance,
            self.microprice_bps,
            self.ofi,
            self.trade_pressure,
            self.ret_1s_bps,
            self.ret_10s_bps,
            self.spy_1s_bps,
            self.spy_10s_bps,
            self.residual_1s_bps,
            self.residual_10s_bps,
            self.volatility_bps,
            self.bid_replenishment,
            self.vs_vwap_bps,
            self.range_bps,
            self.messages_1s as f64,
            self.trade_shares_10s as f64,
            self.quote_age_ns as f64,
            self.bid_size as f64,
            self.ask_size as f64,
        ]
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Sleeve {
    Absorption,
    Continuation,
    CatchUp,
    Unfiltered,
}

#[derive(Clone, Copy, Debug, serde::Serialize)]
pub struct Choice {
    pub sleeve: Sleeve,
    /// Absent only for the explicit untrained control.
    pub edge_bps: Option<f64>,
}

#[derive(Clone, Copy)]
pub(crate) struct Inputs {
    pub x: [f64; DIM],
    pub mask: u8,
}
/// Same-time spread plus nominal round trip fees. Does not read an order or a fill.
fn axes(c: &Cross) -> Option<[f64; 6]> {
    let q = c.signal.quote;
    let f = c.signal.features;
    let n = entry_size(q) as i32;
    if n == 0
        || !(8..=62).contains(&c.peers)
        || !(1..64).contains(&c.signal.symbol)
        || f.quote_age_ns > SECOND
        || q.ask_size != f.ask_size
        || q.bid_size != f.bid_size
        || c.directional_prints_60s < 2
        || c.shares_60s == 0
        || c.shares_300s < c.shares_60s
        || !(-8.0..=8.0).contains(&c.relative_300s_z)
        || !(-1000.0..=1000.0).contains(&c.lag_60s_bps)
        || !(0.0..=5.0).contains(&c.volume_ratio_60s)
        || [
            c.peer_ofi,
            f.ofi,
            c.trade_pressure_60s,
            c.sign_persistence_60s,
        ]
        .iter()
        .any(|v| !(-1.0..=1.0).contains(v))
    {
        return None;
    }
    let fees = costs(q, n, false).total() + costs(q, -n, false).total();
    let crossing = i64::from(n) * (q.ask - q.bid);
    let p = i64::from(n) * q.ask;
    let hurdle = ((fees + crossing) * 10_000) as f64 / p as f64;
    let burst = c.volume_ratio_60s * c.trade_pressure_60s * (1.0 + c.sign_persistence_60s) / 2.0;
    Some([
        hurdle,
        c.relative_300s_z,
        c.lag_60s_bps,
        c.peer_ofi,
        f.ofi,
        burst,
    ])
}

pub(crate) fn vector(c: &Cross) -> Option<Inputs> {
    let [hurdle, z, lag, peer, ofi, burst] = axes(c)?;
    let q = c.signal.quote;
    let f = c.signal.features;
    let n = entry_size(q);
    let mut x = [0.; DIM];
    x[..20].copy_from_slice(&f.inputs());
    x[20..47].copy_from_slice(&[
        f64::from(c.peers),
        c.breadth_10s,
        peer,
        c.peer_10s_bps,
        c.peer_60s_bps,
        c.stock_10s_bps,
        c.spy_10s_bps,
        c.stock_60s_bps,
        c.spy_60s_bps,
        c.lag_10s_bps,
        lag,
        c.acceleration_bps,
        c.stock_300s_bps,
        c.spy_300s_bps,
        c.peer_300s_bps,
        c.lag_300s_bps,
        c.breadth_300s,
        c.peer_mad_300s_bps,
        z,
        c.volume_ratio_60s,
        c.vs_vwap_60s_bps,
        c.vs_vwap_300s_bps,
        c.trade_pressure_60s,
        c.sign_persistence_60s,
        c.shares_60s as f64,
        c.shares_300s as f64,
        c.directional_prints_60s as f64,
    ]);
    let r = lag.clamp(-50., 50.);
    let refill = f.bid_replenishment;
    x[47..].copy_from_slice(&[
        hurdle,
        (q.ask * i64::from(n)) as f64 / 1e6,
        f64::from(n.min(q.bid_size / 10)) / f64::from(n),
        burst,
        burst.abs(),
        burst * z,
        burst * ofi,
        burst * refill,
        r * ofi,
        r * refill,
        burst * c.vs_vwap_60s_bps,
        peer - ofi,
        burst * f.ret_1s_bps,
        f.trade_pressure - c.trade_pressure_60s,
        burst * f.trade_pressure,
        z * refill,
        r / hurdle,
    ]);
    if c.peers < 8 || !x.iter().all(|v| v.is_finite()) {
        return None;
    }
    let absorb = burst < 0. && f.ret_1s_bps >= 0. && refill > 0. && ofi > 0.;
    let follow = burst > 0. && z > 0. && c.stock_10s_bps > 0. && ofi > 0.;
    let recover =
        lag > 0. && c.acceleration_bps <= 0. && ofi > 0. && (refill > 0. || f.ret_1s_bps >= 0.);
    Some(Inputs {
        x,
        mask: u8::from(follow) | (u8::from(absorb) << 1) | (u8::from(recover) << 2),
    })
}

/// Preorder, strictly forward child offsets. A terminal has feature -1.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Node {
    feature: i16,
    value: f64,
    left: usize,
    right: usize,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Tree {
    nodes: Vec<Node>,
}
impl Tree {
    fn valid(&self, width: usize) -> bool {
        fn end(t: &Tree, width: usize, i: usize, depth: usize) -> Option<usize> {
            let n = t.nodes.get(i)?;
            if !n.value.is_finite() {
                return None;
            }
            if n.feature == -1 {
                return (n.left == 0 && n.right == 0).then_some(i + 1);
            }
            if depth == 3
                || n.feature as usize >= width
                || n.left != i + 1
                || end(t, width, n.left, depth + 1)? != n.right
            {
                return None;
            }
            end(t, width, n.right, depth + 1)
        }
        self.nodes.len() <= 15 && end(self, width, 0, 0) == Some(self.nodes.len())
    }
    #[inline]
    fn predict(&self, x: &[f64; DIM]) -> f64 {
        let mut i = 0;
        loop {
            let n = &self.nodes[i];
            if n.feature == -1 {
                return n.value;
            }
            i = if x[n.feature as usize] <= n.value {
                n.left
            } else {
                n.right
            };
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Head {
    Boosted {
        trees: Vec<Tree>,
    },
    Linear {
        count: usize,
        center: Vec<f64>,
        scale: Vec<f64>,
        weights: Vec<f64>,
        intercept: f64,
    },
}
impl Head {
    fn valid(&self, n: usize, width: usize) -> bool {
        match self {
            Self::Boosted { trees } => trees.len() == 64 && trees.iter().all(|t| t.valid(width)),
            Self::Linear {
                count,
                center,
                scale,
                weights,
                intercept,
            } => {
                *count == n
                    && intercept.is_finite()
                    && [center, scale, weights]
                        .iter()
                        .all(|a| a.len() == width && a.iter().all(|v| v.is_finite()))
                    && scale.iter().all(|v| *v > 0.)
            }
        }
    }
    fn predict(&self, x: &[f64; DIM]) -> f64 {
        match self {
            Self::Boosted { trees } => trees.iter().map(|t| t.predict(x)).sum(),
            Self::Linear {
                center,
                scale,
                weights,
                intercept,
                ..
            } => weights.iter().enumerate().fold(*intercept, |v, (i, w)| {
                v + w * ((x[i] - center[i]) / scale[i]).clamp(-5., 5.)
            }),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Weights {
    version: String,
    names: Vec<String>,
    n: usize,
    hold: u64,
    through: u64,
    heads: [Head; 2],
}
impl Weights {
    fn valid(&self, open: u64, hold: u64) -> bool {
        let width = self.names.len();
        self.version == "aranzal-iex-pressure-1"
            && calibration_close(self.through)
            && self.through < open
            && hold == self.hold
            && self.n >= 1_000
            && matches!(width, 20 | DIM)
            && self.names == NAMES[..width]
            && std::mem::discriminant(&self.heads[0]) == std::mem::discriminant(&self.heads[1])
            && self.heads.iter().all(|h| h.valid(self.n, width))
    }
}

enum Forecast {
    None,
    Fitted(Weights),
    Grid(Grid),
}
pub struct Gate {
    pub(crate) hold: u64,
    model: Forecast,
}
pub(crate) struct Assessment {
    pub heads: Option<[f64; 2]>,
    pub choice: Option<Choice>,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Arm {
    Union,
    Absorption,
    Continuation,
    CatchUp,
    All,
}
impl Arm {
    fn subset(self, mask: u8) -> u8 {
        match self {
            Self::Union => mask,
            Self::All => mask | 8,
            Self::Absorption => mask & 2,
            Self::Continuation => mask & 1,
            Self::CatchUp => mask & 4,
        }
    }
}
impl Gate {
    pub fn load(kind: &str, buf: &[u8], day: Session, hold: u64) -> Result<Self, &'static str> {
        if !matches!(hold, 30 | 120 | 300) {
            return Err("unsupported holding period");
        }
        let model = match kind {
            "rules" if buf.is_empty() => Forecast::None,
            "grid" if hold == 120 => Forecast::Grid(Grid::load(buf, day.open)?),
            "fitted" => {
                let mut w: Weights = serde_json::from_slice(buf).map_err(|_| "malformed head")?;
                if !w.valid(day.open, hold) {
                    return Err("wrong fit, inputs or chronology");
                }
                // Dense LightGBM inference omits |x| <= 1e-35f as zero.
                // Canonicalize once, preserving the hot-path x <= threshold.
                let eps = f64::from(1e-35_f32);
                for head in &mut w.heads {
                    if let Head::Boosted { trees } = head {
                        for node in trees.iter_mut().flat_map(|tree| &mut tree.nodes) {
                            if node.feature >= 0 && node.value.abs() <= eps {
                                node.value = if node.value < 0. {
                                    (-eps).next_down()
                                } else {
                                    eps
                                };
                            }
                        }
                    }
                }
                Forecast::Fitted(w)
            }
            _ => return Err("unknown model"),
        };
        Ok(Self { hold, model })
    }
    pub(crate) fn valid_for(&self, day: Session) -> bool {
        matches!(self.hold, 30 | 120 | 300)
            && match &self.model {
                Forecast::None => true,
                Forecast::Grid(g) => self.hold == 120 && g.through_ns < day.open,
                Forecast::Fitted(w) => w.through < day.open && w.hold == self.hold,
            }
    }
    fn predict(&self, x: &Inputs) -> Option<[f64; 2]> {
        match &self.model {
            Forecast::None => None,
            Forecast::Fitted(m) => Some(m.heads.each_ref().map(|h| h.predict(&x.x))),
            Forecast::Grid(g) => Some(g.score(x)),
        }
    }
    /// None is outside this arm. A scored rejection retains both forecasts.
    pub(crate) fn assess(&self, x: &Inputs, arm: Arm) -> Option<Assessment> {
        let mask = arm.subset(x.mask);
        if mask == 0 {
            return None;
        }
        let heads = self.predict(x);
        let edge = match heads {
            Some([a, b]) if a.is_finite() && b.is_finite() && a > 0. && b > 0. => Some(a.min(b)),
            None if matches!(self.model, Forecast::None) => None,
            _ => {
                return Some(Assessment {
                    heads,
                    choice: None,
                });
            }
        };
        let sleeve = if mask & 2 != 0 {
            Sleeve::Absorption
        } else if mask & 1 != 0 {
            Sleeve::Continuation
        } else if mask & 4 != 0 {
            Sleeve::CatchUp
        } else {
            Sleeve::Unfiltered
        };
        Some(Assessment {
            heads,
            choice: Some(Choice {
                sleeve,
                edge_bps: edge,
            }),
        })
    }
}
