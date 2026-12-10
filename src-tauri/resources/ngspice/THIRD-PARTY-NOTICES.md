# Third-party software

Boardx bundles the official 64-bit Windows ngspice 47 package as a separate command-line process.

## ngspice 47

The official Windows package is distributed under the licenses recorded in `Spice64/docs/COPYING`. The notice covers the modified BSD license and identifies separately licensed LGPL, GPL, MPL, public-domain, and CC-BY-SA components included in the package. The corresponding source archive is included at `source/ngspice-47.tar.gz`.

Upstream release: <https://sourceforge.net/projects/ngspice/files/ng-spice-rework/47/>

SHA-256 of the upstream Windows archive `ngspice-47_64.7z`:

```text
59225971BD68CDD1199443649AA4615A9E6D684933F205AB49006A3942518F5A
```

SHA-256 of the included source archive `ngspice-47.tar.gz`:

```text
894E649651F1838A14095E5A5439E7D3AA63E87EDE14D283173FDA4FCDEF675F
```

## Runtime libraries

- `bin/sndfile.dll` is libsndfile 1.2.2, distributed under LGPL 2.1 or later. Its license is in `licenses/libsndfile-COPYING.txt`, and matching source is included at `source/libsndfile-1.2.2.tar.gz`.
- `bin/samplerate.dll` is libsamplerate, distributed under BSD-2-Clause. Its license is in `licenses/libsamplerate-COPYING.txt`. Upstream source is available at <https://github.com/libsndfile/libsamplerate>.
- `bin/libomp140.x86_64.dll` is the LLVM OpenMP runtime, distributed under Apache-2.0 with LLVM exceptions. The license is in `licenses/LLVM-LICENSE.txt`.

The Boardx runtime starts ngspice as an independent process and does not link ngspice libraries into Boardx binaries.
