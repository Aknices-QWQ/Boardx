# Third-party software

Boardx bundles the official Python 3.14.3 embeddable package for Windows (amd64) together with
scientific Python packages under `Lib/site-packages/`. These files are distributed with Boardx
and are not shared with or installed into any system Python.

## Python 3.14.3

The embeddable runtime is distributed under the Python Software Foundation License Version 2.
The license text is included at `LICENSE.txt`.
Upstream release: <https://www.python.org/downloads/release/python-3143/>

## Bundled Python packages

Each package retains its upstream license files inside its own `*.dist-info` directory
(for example `numpy-2.4.2.dist-info/licenses/`). Direct packages:

| Package | Version | License |
| --- | --- | --- |
| numpy | 2.4.2 | BSD-3-Clause and bundled component licenses (see `numpy-2.4.2.dist-info/licenses/`) |
| scipy | 1.17.1 | BSD-3-Clause (see `scipy-1.17.1.dist-info/LICENSE.txt`) |
| matplotlib | 3.10.8 | Matplotlib License (see `matplotlib-3.10.8.dist-info/LICENSE`) |
| contourpy | 1.4.0 | BSD-3-Clause |
| cycler | 0.12.1 | BSD-3-Clause |
| fonttools | 4.69.1 | MIT |
| kiwisolver | 1.5.1 | BSD-3-Clause |
| packaging | 26.4 | Apache-2.0 OR BSD-2-Clause |
| pillow | 13.0.0 | MIT-CMU |
| pyparsing | 3.3.4 | MIT |
| python-dateutil | 4.0.0 | BSD-3-Clause |
| tzdata | 2026.6 | Apache-2.0 |

The `boardx` package in `Lib/site-packages/boardx/` is Boardx's own built-in library and is not
a third-party component.

## Library policy

The bundled runtime and `Lib/site-packages/` are read-only while scripts execute. Scripts must not
install, update or delete packages in the bundled environment.
