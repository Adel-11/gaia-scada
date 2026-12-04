# Gaia SCADA

SCADA web open source pour la supervision de procédés. Cette version propose un poste d'exploitation et un éditeur vectoriel reliés à un simulateur de deux pompes. Le serveur Rust conserve les données dans un volume durable. Le dépôt est sous licence MIT.

- [Encyclopédie du projet](docs/ENCYCLOPEDIE.md)
- [État et consignes de reprise](docs/REPRISE.md)
- [Références visuelles](docs/REFERENCES-VISUELLES.md)

## Démarrer

```sh
docker build -t gaia-scada .
docker volume create gaia-scada-data
docker run --rm -p 127.0.0.1:8080:8080 -v gaia-scada-data:/data gaia-scada
```

Ouvrir http://127.0.0.1:8080. Pour un environnement privé, définir SCADA_PASSWORD afin que les mutations exigent l'authentification HTTP Basic. SCADA_USERNAME vaut admin par défaut. Servir l'application derrière HTTPS pour les accès distants. L'instance publique utilise exclusivement des points et commandes simulés.

## Repères techniques

`GET /healthz` vérifie le service. `GET /api/state` expose l'état opérateur et le projet. Le fichier SCADA_DATA_FILE doit être placé sur un volume durable. La remise en service d'un vrai automate, les comptes internes et le cycle de mise en service OT font partie des travaux de l'encyclopédie.
