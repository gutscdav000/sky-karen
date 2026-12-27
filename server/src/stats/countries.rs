//! The country below a position, from a grid of Natural Earth outlines.
//!
//! One lookup reads one cell, so the cost does not depend on the outlines.
//! A cell is 0.25 degrees wide: near a border or a coast the answer can be
//! the neighbour, and very small states have no cell.

use std::sync::LazyLock;

use super::tables::{CELLS_PER_DEGREE, COUNTRIES, COUNTRY_RUNS};
use crate::domain::Position;

const COLUMNS: usize = 360 * CELLS_PER_DEGREE as usize;
const ROWS: usize = 180 * CELLS_PER_DEGREE as usize;

/// One country number per cell, row by row from the south-west corner.
static CELLS: LazyLock<Vec<u8>> = LazyLock::new(|| {
    let mut cells = Vec::with_capacity(COLUMNS * ROWS);
    for run in COUNTRY_RUNS.split(' ') {
        let (country, length) = run.split_once(':').expect("a run is country:length");
        let country = u8::from_str_radix(country, 36).expect("a country number");
        let length = usize::from_str_radix(length, 36).expect("a run length");
        cells.resize(cells.len() + length, country);
    }
    assert_eq!(cells.len(), COLUMNS * ROWS, "the runs fill the grid");
    cells
});

/// The country at `position`; `None` over sea or outside every outline.
#[must_use]
pub fn country_at(position: Position) -> Option<&'static str> {
    let cell = |degrees: f64, count: usize| {
        // Not negative: latitude and longitude are checked types.
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let index = (degrees * f64::from(CELLS_PER_DEGREE)) as usize;
        index.min(count - 1)
    };
    let row = cell(position.latitude.degrees() + 90.0, ROWS);
    let column = cell(position.longitude.degrees() + 180.0, COLUMNS);
    let country = usize::from(CELLS[row * COLUMNS + column]);
    country.checked_sub(1).map(|index| COUNTRIES[index])
}
