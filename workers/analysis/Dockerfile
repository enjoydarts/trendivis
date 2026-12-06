FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    OPENBLAS_NUM_THREADS=1 \
    OMP_NUM_THREADS=1 \
    NUMBA_NUM_THREADS=1

WORKDIR /analysis

FROM base AS dependencies
COPY requirements.lock .
RUN python -m pip install --disable-pip-version-check --no-cache-dir --require-hashes --only-binary=:all: -r requirements.lock \
    && python -m pip check \
    && openbb-build

FROM dependencies AS probe
COPY phase0/ phase0/
COPY engine/ engine/
COPY tests/ tests/
CMD ["python", "-m", "phase0"]

FROM base AS engine
COPY requirements-engine.lock .
RUN python -m pip install --disable-pip-version-check --no-cache-dir --require-hashes --only-binary=:all: -r requirements-engine.lock \
    && python -m pip check
COPY engine/ engine/
ENTRYPOINT ["python", "-m", "engine"]
