# The Pi agent directory contents shared by the Home Manager module and
# non-Home-Manager hosts, such as a server that links them into a writable
# agent directory so auth.json, sessions, and npm packages can live beside them.
{
  piPackage,
  unified-review,
}: pkgs: {
  extraPackages ? null,
  extraSkills ? [],
  # File or directory names under extensions/ to leave out, such as
  # "sticky-model.ts" on a host whose working directories never repeat.
  excludeExtensions ? [],
  # Merged over the base settings; packages are appended to the base packages.
  settings ? {},
}: let
  inherit (pkgs) lib;
  piAgentSource = ./pi-coding-agent;
  kotlinLsp = pkgs.callPackage ./kotlin-lsp.nix {};
  xtermHeadless = pkgs.callPackage ./xterm-headless.nix {};

  # Extensions import ../components relative to their real store path, so
  # both directories must stay siblings in one output.
  removeExcludedExtensions = lib.optionalString (excludeExtensions != []) (''
      chmod -R u+w $out/extensions
    ''
    + lib.concatMapStrings (name: ''
      rm -r $out/extensions/${lib.escapeShellArg name}
    '')
    excludeExtensions);
  piAgentDir = pkgs.runCommand "pi-agent-dir" {} (''
      mkdir -p $out/node_modules/@xterm
      cp -R ${piAgentSource}/components $out/components
      cp -R ${piAgentSource}/extensions $out/extensions
      cp ${piAgentSource}/usage-contract.ts $out/usage-contract.ts
      cp -R ${xtermHeadless} $out/node_modules/@xterm/headless
    ''
    + removeExcludedExtensions);

  usageContractPackage = pkgs.runCommand "pi-usage-contract" {} ''
    mkdir -p $out
    cp ${piAgentSource}/usage-contract.ts $out/index.ts
    cat > $out/package.json <<'EOF'
    {
      "name": "usage-contract",
      "private": true,
      "type": "module",
      "main": "./index.ts",
      "exports": "./index.ts"
    }
    EOF
  '';

  vscodeLangservers = pkgs.runCommand "vscode-langservers-extracted-node22" {} ''
    mkdir -p $out
    cp -R ${pkgs.vscode-langservers-extracted}/* $out/
    chmod -R u+w $out
    writeWrapper() {
      local name="$1"
      local entrypoint="$2"
      printf '%s\n' \
        '#!${pkgs.runtimeShell}' \
        "exec ${pkgs.nodejs_22}/bin/node \"$out/lib/extensions/$entrypoint\" \"\$@\"" \
        > "$out/bin/$name"
      chmod +x "$out/bin/$name"
    }

    writeWrapper vscode-html-language-server html-language-features/server/dist/node/htmlServerMain.js
    writeWrapper vscode-css-language-server css-language-features/server/dist/node/cssServerMain.js
    writeWrapper vscode-json-language-server json-language-features/server/dist/node/jsonServerMain.js
    writeWrapper vscode-eslint-language-server eslint-language-features/server/out/eslintServer.js
  '';

  baseSettings = {
    theme = "gruvbox";
    hideThinkingBlock = false;
    enableSkillCommands = true;
    packages = [
      "npm:pi-web-access@0.13.0"
      (toString unified-review)
    ];
  };

  defaultExtraPackages = [
    pkgs.alejandra
    pkgs.basedpyright
    pkgs.bash-language-server
    pkgs.cargo
    pkgs.clang-tools
    pkgs.clippy
    pkgs.delta
    (pkgs.lib.lowPrio pkgs.dotnet-sdk)
    pkgs.ffmpeg
    kotlinLsp
    pkgs.ktlint
    pkgs.lua-language-server
    pkgs.marksman
    pkgs.nixd
    pkgs.prettier
    pkgs.roslyn-ls
    pkgs.ruff
    pkgs.rust-analyzer
    pkgs.rustc
    pkgs.rustfmt
    pkgs.shfmt
    pkgs.sourcekit-lsp
    pkgs.swift
    pkgs.swiftpm
    pkgs.sqlfluff
    pkgs.stylua
    pkgs.swiftlint
    pkgs.taskwarrior3
    pkgs.terraform
    pkgs.terraform-ls
    vscodeLangservers
    pkgs.vtsls
    pkgs.yaml-language-server
    pkgs.yt-dlp
  ];
  resolvedExtraPackages =
    if extraPackages == null
    then defaultExtraPackages
    else extraPackages;

  impeccableBuildNpmPackage = pkgs.buildNpmPackage.override {nodejs = pkgs.nodejs_24;};
  impeccablePiSkill = impeccableBuildNpmPackage rec {
    pname = "impeccable-pi-skill";
    version = "4.2.0";

    src = pkgs.fetchFromGitHub {
      owner = "pbakaus";
      repo = "impeccable";
      rev = "skill-v${version}";
      hash = "sha256-2Da+yExdghtRaLnjUksiCGCS7Q5jzcKdRmAsiaAQ+KI=";
    };

    postPatch = ''
      cp ${./impeccable/package-lock.json} package-lock.json
    '';

    npmDepsHash = "sha256-DWkv2dD+DX7PGDNYGaC5WSUEQANmHj3Om8P6gZDQo+4=";
    dontNpmBuild = true;
    PUPPETEER_SKIP_DOWNLOAD = "1";

    installPhase = ''
      runHook preInstall

      node scripts/build.js --skip-root-sync
      mkdir -p $out
      cp -R dist/pi/.pi/skills/impeccable/* $out/

      while IFS= read -r file; do
        substituteInPlace "$file" \
          --replace-quiet '.pi/skills/impeccable/scripts' './scripts'
      done < <(find $out -name '*.md')

      runHook postInstall
    '';
  };

  localSkillsDir = ../skills;
  localSkillEntries = builtins.readDir localSkillsDir;
  localSkillNames =
    builtins.filter (name: localSkillEntries.${name} == "directory")
    (builtins.attrNames localSkillEntries);
  piSkills = pkgs.linkFarm "pi-skills" (
    map (name: {
      inherit name;
      path = localSkillsDir + "/${name}";
    })
    localSkillNames
    ++ [
      {
        name = "impeccable";
        path = impeccablePiSkill;
      }
    ]
    ++ extraSkills
  );

  gruvboxTheme = {
    "$schema" = "https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/src/modes/interactive/theme/theme-schema.json";
    name = "gruvbox";
    vars = {
      bg = "#282828";
      bg1 = "#3c3836";
      bg2 = "#504945";
      bg3 = "#665c54";
      fg = "#ebdbb2";
      fg0 = "#fbf1c7";
      fg2 = "#d5c4a1";
      fg4 = "#a89984";
      red = "#cc241d";
      green = "#98971a";
      yellow = "#d79921";
      blue = "#458588";
      purple = "#b16286";
      aqua = "#689d6a";
      orange = "#d65d0e";
      gray = "#a89984";
      brightred = "#fb4934";
      brightgreen = "#b8bb26";
      brightyellow = "#fabd2f";
      brightblue = "#83a598";
      brightpurple = "#d3869b";
      brightaqua = "#8ec07c";
      brightgray = "#928374";
    };
    colors = {
      accent = "yellow";
      border = "bg3";
      borderAccent = "yellow";
      borderMuted = "bg2";
      success = "green";
      error = "red";
      warning = "orange";
      muted = "gray";
      dim = "fg4";
      text = "";
      thinkingText = "fg2";
      selectedBg = "bg2";
      userMessageBg = "bg1";
      userMessageText = "";
      customMessageBg = "bg1";
      customMessageText = "";
      customMessageLabel = "yellow";
      toolPendingBg = "bg1";
      toolSuccessBg = "bg1";
      toolErrorBg = "bg1";
      toolTitle = "yellow";
      toolOutput = "";
      mdHeading = "orange";
      mdLink = "blue";
      mdLinkUrl = "aqua";
      mdCode = "yellow";
      mdCodeBlock = "";
      mdCodeBlockBorder = "bg3";
      mdQuote = "fg2";
      mdQuoteBorder = "gray";
      mdHr = "bg3";
      mdListBullet = "yellow";
      toolDiffAdded = "green";
      toolDiffRemoved = "red";
      toolDiffContext = "gray";
      syntaxComment = "gray";
      syntaxKeyword = "red";
      syntaxFunction = "blue";
      syntaxVariable = "fg";
      syntaxString = "green";
      syntaxNumber = "purple";
      syntaxType = "yellow";
      syntaxOperator = "orange";
      syntaxPunctuation = "fg4";
      thinkingOff = "bg3";
      thinkingMinimal = "brightgray";
      thinkingLow = "blue";
      thinkingMedium = "brightblue";
      thinkingHigh = "brightpurple";
      thinkingXhigh = "brightred";
      bashMode = "orange";
    };
    export = {
      pageBg = "#282828";
      cardBg = "#3c3836";
      infoBg = "#504945";
    };
  };

  mergedSettings =
    lib.recursiveUpdate baseSettings (removeAttrs settings ["packages"])
    // {packages = baseSettings.packages ++ settings.packages or [];};
in rec {
  package = piPackage pkgs;
  extraPackages = resolvedExtraPackages;

  # The pi binary with the extra packages on PATH, as Home Manager wraps it.
  wrappedPackage =
    if extraPackages == []
    then package
    else
      pkgs.symlinkJoin {
        inherit (package) meta;
        name = "${lib.getName package}-wrapped-${lib.getVersion package}";
        paths = [package];
        nativeBuildInputs = [pkgs.makeWrapper];
        postBuild = ''
          wrapProgram $out/bin/pi --suffix PATH : ${lib.makeBinPath extraPackages}
        '';
      };

  context = ../global-instructions.md;
  settings = baseSettings;

  # Agent-directory paths, relative to the directory, mapped to store paths.
  resources = {
    "themes/gruvbox.json" = pkgs.writeText "gruvbox.json" (builtins.toJSON gruvboxTheme);
    "components" = piAgentDir + "/components";
    "extensions" = piAgentDir + "/extensions";
    "node_modules/@xterm/headless" = xtermHeadless;
    "usage-contract.ts" = piAgentSource + "/usage-contract.ts";
    "node_modules/usage-contract" = usageContractPackage;
    "skills" = piSkills;
    "prompts" = ../prompts;
  };

  # resources plus the files Home Manager writes from its own options.
  files =
    resources
    // {
      "AGENTS.md" = context;
      "settings.json" = pkgs.writeText "pi-coding-agent-settings.json" (builtins.toJSON mergedSettings);
    };
}
