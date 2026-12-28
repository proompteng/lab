//! Two 120s forecasts in basis points per cell of a six-dimensional table.
//! The caller verifies the artifact digest and requires a strictly positive score.
use crate::{model::Inputs, session::calibration_close};
use serde::Deserialize;

const NAMES: [&str; 6] = [
    "cost_bps",
    "relative_300s_z",
    "lag_60s_bps",
    "peer_ofi",
    "ofi",
    "burst",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Artifact {
    version: String,
    through_ns: u64,
    names: [String; 6],
    edges: [[f64; 3]; 6],
    values: Vec<[f64; 2]>,
}

pub struct Grid {
    pub(crate) through_ns: u64,
    edges: [[f64; 3]; 6],
    values: Box<[[f64; 2]; 4096]>,
}

impl Grid {
    pub fn load(bytes: &[u8], session_open_ns: u64) -> Result<Self, &'static str> {
        let m: Artifact = serde_json::from_slice(bytes).map_err(|_| "invalid wide gate JSON")?;
        if m.version != "aranzal-iex-grid-1"
            || !calibration_close(m.through_ns)
            || m.through_ns >= session_open_ns
            || m.names != NAMES
            || m.edges
                .iter()
                .any(|e| !e.is_sorted() || e.iter().any(|v| !v.is_finite()))
            || m.values.iter().flatten().any(|v| !v.is_finite())
        {
            return Err("incompatible or noncausal wide gate");
        }
        Ok(Self {
            through_ns: m.through_ns,
            edges: m.edges,
            values: m
                .values
                .into_boxed_slice()
                .try_into()
                .map_err(|_| "expected 4096 cells")?,
        })
    }

    fn index(&self, x: [f64; 6]) -> usize {
        let mut i = 0;
        for (v, [a, b, c]) in x.into_iter().zip(self.edges) {
            i = i * 4 + usize::from(v > a) + usize::from(v > b) + usize::from(v > c);
        }
        i
    }

    /// Apply exactly the same raw values as the expanded vector.
    pub fn score(&self, row: &Inputs) -> [f64; 2] {
        let x = &row.x;
        self.values[self.index([x[47], x[38], x[30], x[22], x[3], x[50]])]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const END: u64 = 1_546_290_000_000_000_000;
    #[test]
    fn cell_order_and_ties() {
        let m = Grid {
            through_ns: END,
            edges: [[-1., 0., 1.]; 6],
            values: Box::new([[0.; 2]; 4096]),
        };
        for i in 0..4096 {
            let row = std::array::from_fn(|k| ((i >> (10 - 2 * k)) & 3) as f64 - 1.);
            assert_eq!(m.index(row), i);
        }
    }

    #[test]
    fn schema_and_chronology() {
        let mut doc = serde_json::json!({"version":"aranzal-iex-grid-1","through_ns":END,"names":NAMES,
            "edges":vec![[-1.,0.,1.];6],"values":vec![[0.,0.];4096]});
        let load = |d: &serde_json::Value, open| Grid::load(&serde_json::to_vec(d).unwrap(), open);
        assert!(load(&doc, END + 1).is_ok());
        assert!(load(&doc, END).is_err());
        assert!(load(&doc, END - 1).is_err());
        doc["names"][0] = "wrong".into();
        assert!(load(&doc, END + 1).is_err());
        doc["names"][0] = NAMES[0].into();
        doc["edges"][2][0] = 2.into();
        assert!(load(&doc, END + 1).is_err());
        doc["edges"][2][0] = (-1).into();
        doc["values"].as_array_mut().unwrap().pop();
        assert!(load(&doc, END + 1).is_err());
    }
}
