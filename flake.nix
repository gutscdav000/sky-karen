{
  description = "sky-karen: pinned Rust toolchain, dev shell and checks";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    crane.url = "github:ipetkov/crane";
  };

  outputs =
    {
      self,
      nixpkgs,
      rust-overlay,
      crane,
    }:
    let
      # nixpkgs dropped x86_64-darwin (Intel Macs) in 26.11.
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems =
        f:
        nixpkgs.lib.genAttrs systems (
          system:
          f (
            import nixpkgs {
              inherit system;
              overlays = [ rust-overlay.overlays.default ];
            }
          )
        );

      # Everything per system derives from rust-toolchain.toml.
      mkProject =
        pkgs:
        let
          toolchain = pkgs.rust-bin.fromRustupToolchainFile ./server/rust-toolchain.toml;
          craneLib = (crane.mkLib pkgs).overrideToolchain toolchain;
          # Cargo sources plus every test fixture (JSON, CSV and gzip files
          # that tests read at compile or run time).
          src = pkgs.lib.cleanSourceWith {
            src = ./server;
            name = "source";
            filter =
              path: type:
              (craneLib.filterCargoSources path type) || (builtins.match ".*/tests/fixtures(/.*)?" path != null);
          };
          commonArgs = {
            inherit src;
            strictDeps = true;
          };
          # Dependencies build once and are reused by every check below.
          cargoArtifacts = craneLib.buildDepsOnly commonArgs;
        in
        {
          inherit toolchain;
          package = craneLib.buildPackage (
            commonArgs
            // {
              inherit cargoArtifacts;
              doCheck = false;
            }
          );
          checks = {
            fmt = craneLib.cargoFmt { inherit src; };
            clippy = craneLib.cargoClippy (
              commonArgs
              // {
                inherit cargoArtifacts;
                cargoClippyExtraArgs = "--workspace --all-targets -- -D warnings";
                doInstallCargoArtifacts = false;
              }
            );
            # Offline tests only; live OpenSky tests are #[ignore]d.
            test = craneLib.cargoNextest (
              commonArgs
              // {
                inherit cargoArtifacts;
                cargoNextestExtraArgs = "--workspace";
                doInstallCargoArtifacts = false;
              }
            );
          };
        };
    in
    {
      packages = forAllSystems (pkgs: {
        default = (mkProject pkgs).package;
      });

      checks = forAllSystems (
        pkgs:
        let
          project = mkProject pkgs;
        in
        project.checks // { build = project.package; }
      );

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            (mkProject pkgs).toolchain
            pkgs.just
            pkgs.sops
            pkgs.age
            pkgs.cargo-nextest
          ];
        };
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt-rfc-style);
    };
}
