# Site layer tohoto shopu

> V šabloně (`Algawebbusiness/storefront`) je tohle neutrální výchozí site layer: shop bez úprav.
> Ve forku shopu tento soubor **přepiš** popisem shopu. Šablona ho po vzniku forku už nemění.
> Pravidla a postupy: [`docs/SITES.md`](../../docs/SITES.md).

## Shop

- **Název / id:** _(např. Zahradnictví Hnojice / `zahradnictvi`)_
- **Produkční URL:** _…_
- **Saleor kanál:** _…_
- **Coolify aplikace:** _…_
- **Kontakt na klienta:** _…_

## Co je v tomto shopu jinak než v šabloně

| Úprava                                                 | Kde                                                                                |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| _např. vlastní homepage (hero, příležitosti, recenze)_ | `src/site/components/home/`, slot `HomePage`                                       |
| _např. konfigurátor vazeb_                             | `src/app/[channel]/(main)/(site)/bouquet-builder/`, `src/site/components/bouquet/` |
| _např. přepínač světlý/tmavý motiv_                    | slot `HeaderActions` + `RootProviders` (next-themes)                               |

## Závislosti navíc (proti šabloně)

- _např. `next-themes`, `zustand`_

## Proměnné prostředí navíc

| Proměnná | Účel |
| -------- | ---- |
| _…_      | _…_  |

## Výjimky z driftu

Viz `src/site/core-drift-allow.txt`. Ke každé položce uveď, proč nejde přes site layer a jaký je plán, např. PR do šablony.
