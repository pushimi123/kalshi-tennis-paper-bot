"""Probability model and its one learned parameter (beta)."""
import math

from . import config, db


def sigmoid(x: float) -> float:
    if x >= 0:
        return 1.0 / (1.0 + math.exp(-x))
    e = math.exp(x)
    return e / (1.0 + e)


def predict(skill_a: float, skill_b: float, beta: float) -> float:
    return sigmoid(beta * (skill_a - skill_b))


def load_beta() -> tuple[float, int]:
    with db.db() as con:
        row = con.execute("SELECT value FROM settings WHERE key = 'beta'").fetchone()
        count = con.execute(
            "SELECT COUNT(*) AS n FROM predictions WHERE outcome IS NOT NULL AND side_skill_diff IS NOT NULL"
        ).fetchone()
    n = int(count["n"]) if count else 0
    beta = float(row["value"]) if row else config.BETA_DEFAULT
    return beta, n


def fit_beta(min_samples: int = 40) -> float | None:
    """Fit beta by Newton's method on resolved predictions. No intercept: the model is symmetric."""
    with db.db() as con:
        rows = con.execute(
            "SELECT side_skill_diff AS x, outcome AS y FROM predictions "
            "WHERE outcome IS NOT NULL AND side_skill_diff IS NOT NULL"
        ).fetchall()
    samples = [(float(r["x"]), int(r["y"])) for r in rows if abs(float(r["x"])) > 1e-9]
    if len(samples) < min_samples:
        return None
    beta = config.BETA_DEFAULT
    for _ in range(60):
        gradient = 0.0
        hessian = 0.0
        for x, y in samples:
            p = sigmoid(beta * x)
            gradient += (y - p) * x
            hessian += p * (1 - p) * x * x
        if hessian < 1e-9:
            break
        step = gradient / hessian
        beta += step
        beta = min(max(beta, 0.2), 3.0)
        if abs(step) < 1e-6:
            break
    with db.db() as con:
        con.execute(
            "INSERT INTO settings(key, value) VALUES ('beta', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (f"{beta:.5f}",),
        )
        con.execute(
            "INSERT INTO settings(key, value) VALUES ('beta_fit_n', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(len(samples)),),
        )
    return beta
