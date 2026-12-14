# FableFlight Web

Portage navigateur non officiel de [FableFlight](https://github.com/FableFlightTeam/FableFlight),
le simulateur de vol open-source en Rust : le même moteur, compilé en
WebAssembly, rendu en WebGPU avec les mêmes shaders WGSL.

**Jouer : https://gabrieltieche-hue.github.io/FableFlight-Web/**

Navigateur requis : Chrome ou Edge récent avec WebGPU. Sur les GPU qui
plafonnent à 16 textures échantillonnées par étage, le jeu bascule
automatiquement dans un mode de compatibilité ; à 27 et plus, c'est le
renderer complet.

Ce dépôt contient le build web prêt à servir (HTML, JavaScript,
WebAssembly et assets streamés), pas le code source du portage.

## Licence et crédits

FableFlight est sous licence MIT (voir [LICENSE](LICENSE)), © 2026 Rolandjg
et les contributeurs du projet amont :
https://github.com/FableFlightTeam/FableFlight

Données et assets : voir les crédits du README amont (OurAirports,
NASA Black Marble, OpenStreetMap, OpenFreeMap, MakeHuman, polices
Barlow et IBM Plex Mono, AMD FidelityFX, FGAddon).
