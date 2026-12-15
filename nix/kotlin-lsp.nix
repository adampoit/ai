{
  alsa-lib,
  autoPatchelfHook,
  cups,
  fetchurl,
  fontconfig,
  freetype,
  lib,
  libGL,
  libx11,
  libxext,
  libxi,
  libxrender,
  libxtst,
  stdenv,
  stdenvNoCC,
  unzip,
}: let
  # JetBrains preview builds expire; the update-kotlin-lsp workflow refreshes this pin.
  pin = builtins.fromJSON (builtins.readFile ./kotlin-lsp-pin.json);
  inherit (pin) version;
  system = stdenv.hostPlatform.system;
  archiveSuffixes = {
    aarch64-darwin = "-aarch64.sit";
    x86_64-darwin = ".sit";
    aarch64-linux = "-aarch64.tar.gz";
    x86_64-linux = ".tar.gz";
  };
  suffix = archiveSuffixes.${system} or (throw "kotlin-lsp: unsupported system ${system}");
  builder =
    if stdenv.hostPlatform.isDarwin
    then stdenvNoCC
    else stdenv;
in
  builder.mkDerivation {
    pname = "kotlin-lsp";
    inherit version;

    src = fetchurl {
      url = "https://download.jetbrains.com/language-server/kotlin-server/${version}/kotlin-server-${version}${suffix}";
      hash = pin.hashes.${suffix};
    };

    nativeBuildInputs =
      [unzip]
      ++ lib.optionals stdenv.hostPlatform.isLinux [autoPatchelfHook];
    buildInputs = lib.optionals stdenv.hostPlatform.isLinux [
      alsa-lib
      cups
      fontconfig
      freetype
      libGL
      libx11
      libxext
      libxi
      libxrender
      libxtst
      stdenv.cc.cc
    ];

    unpackPhase = ''
      runHook preUnpack
      ${
        if stdenv.hostPlatform.isDarwin
        # JetBrains uses a .sit suffix for Darwin, but these are ZIP archives.
        then "unzip -q $src"
        else "tar -xzf $src"
      }
      cd kotlin-server-${version}
      runHook postUnpack
    '';

    installPhase = ''
      runHook preInstall
      mkdir -p $out/libexec $out/bin
      cp -a . $out/libexec
      chmod +x $out/libexec/bin/intellij-server
      ln -s $out/libexec/bin/intellij-server $out/bin/kotlin-lsp
      runHook postInstall
    '';

    dontFixup = stdenv.hostPlatform.isDarwin;
    dontStrip = true;
    autoPatchelfIgnoreMissingDeps = true;

    meta = {
      description = "Official Kotlin language server from JetBrains";
      homepage = "https://github.com/Kotlin/kotlin-lsp";
      license = lib.licenses.asl20;
      mainProgram = "kotlin-lsp";
      platforms = builtins.attrNames archiveSuffixes;
      sourceProvenance = [lib.sourceTypes.binaryNativeCode];
    };
  }
