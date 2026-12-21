{piAgent}: {
  config,
  lib,
  pkgs,
  ...
}: let
  piCfg = config.programs.pi-coding-agent;
  agent = piAgent pkgs {
    extraSkills = [
      {
        name = "playwright-cli";
        path = pkgs.playwright-cli + "/share/opencode/skills/playwright-cli";
      }
    ];
  };
in {
  config = {
    programs.pi-coding-agent = {
      enable = true;
      package = lib.mkDefault agent.package;
      inherit (agent) context extraPackages;
      settings = lib.mapAttrs (_: lib.mkDefault) (removeAttrs agent.settings ["packages"]) // {inherit (agent.settings) packages;};
    };

    home.sessionVariables.PI_SKIP_VERSION_CHECK = lib.mkDefault "1";
    home.packages = lib.mkIf (piCfg.package == null) agent.extraPackages;

    home.file = lib.mapAttrs' (path: source: lib.nameValuePair "${piCfg.configDir}/${path}" {inherit source;}) agent.resources;
  };
}
