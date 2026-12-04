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

Ouvrir http://127.0.0.1:8080. Pour un environnement privé, définir SCADA_PASSWORD afin que l'accès aux données et aux commandes exige une session. SCADA_USERNAME vaut admin par défaut. Servir l'application derrière HTTPS pour les accès distants. L'instance publique utilise exclusivement des points et commandes simulés.

## Repères techniques

`GET /healthz` vérifie le service. `GET /api/state` expose l'état opérateur et le projet. Le fichier SCADA_DATA_FILE doit être placé sur un volume durable. La remise en service d'un vrai automate, les comptes internes et le cycle de mise en service OT font partie des travaux de l'encyclopédie.

## Pont MCP local

Le pont stdio expose le brouillon, l'aperçu de l'import, l'import validé et la publication à chaud. Installer ses dépendances dans un environnement Python avec `python -m pip install -r tools/requirements.txt`. Configurer le client MCP avec la commande `python` et le chemin absolu de `tools/mcp_server.py`. Les variables d'environnement du processus sont SCADA_URL, SCADA_USERNAME et SCADA_PASSWORD, et SCADA_MCP_WRITE=1 active l'import et la publication. Le pont ne transmet les requêtes qu'à l'instance configurée.

[Documentation du protocole MCP](https://modelcontextprotocol.io/specification/2025-11-25)

## Démonstration publiée

L’éditeur prend en charge le JSON ainsi que les tables CSV de variables et de liaisons. Les profils de démonstration changent les actions proposées à l’écran. Sur une instance privée initialisée avec un compte, le serveur contrôle les rôles. Le mode public sert un simulateur partagé. Les versions à chaud s’appuient sur un brouillon et un instantané actif. Charger une version au brouillon, puis publier ce brouillon pour effectuer un retour.

Une définition de variable publiée telle que `{"name":"P101.Consigne","persist":false}` réinitialise la consigne simulée lors du redémarrage. Cette option peut aussi être importée dans la définition JSON de la table CSV des variables. Par défaut les consignes sont conservées et les ordres de marche sont effacés au démarrage. Les politiques PLC applicables à un équipement physique relèvent de la mise en service à venir.

## Poste de conduite et passerelle

La station de démonstration donne les niveaux de deux réservoirs, le débit et la pression. Ses pompes et sa vanne sont commandables selon le rôle. Le Designer organise les vues en onglets et propose les symboles de procédé, des liaisons par nom et un aperçu. La passerelle montre l’état du service, des équipements et le journal d’exploitation. Les tendances enregistrent toutes les cinq secondes des mesures de simulation dans deux fichiers rotatifs avec une mémoire bornée.

## Comptes sur une instance privée

Définir SCADA_PASSWORD au premier démarrage pour créer un administrateur. SCADA_USERNAME vaut admin par défaut. Ensuite les comptes et leurs empreintes Argon2 résident dans accounts.json sur le volume. Le mot de passe de démarrage sert à initialiser un volume neuf. Utiliser HTTPS pour les sessions du navigateur. Pour les essais HTTP de boucle locale seulement, SCADA_COOKIE_SECURE=false permet au navigateur d’utiliser le cookie. Les rôles Lecture, Opérateur, Ingénieur et Administrateur sont contrôlés sur le serveur. La démo sans comptes continue de fonctionner avec un profil de simulation et une sélection de profils d’interface.

## Modbus TCP sur une installation privée

Le pilote lit les coils, entrées discrètes, registres holding et input d’automates nommés. Il gère les entiers, les flottants sur deux ou quatre registres, les bits BOOL dans un registre, l’ordre des octets et des mots, et l’échelle avec décalage. En cas de perte de communication, une ancienne mesure devient stale. La passerelle montre également le nombre de points en défaut.

Définir SCADA_MODBUS_CONFIG avec le chemin d’un fichier JSON monté en lecture seule, sur une instance avec comptes activés. Les adresses se règlent dans ce fichier. Les synoptiques gardent leurs liaisons par nom. Le service accepte les adresses privées configurées explicitement. Les adresses de registre sont les offsets du protocole, à partir de zéro.

Exemple de relevé fictif sur boucle locale

    [{
      "id": "PLC-BANC", "name": "Banc Modbus", "address": "127.0.0.1:502", "unit": 1,
      "interval_ms": 2000, "timeout_ms": 600,
      "tags": [
        {"name":"Banc.Pression", "address":17, "source":"holding", "kind":"f32", "word_swap":true},
        {"name":"Banc.Autorisation", "address":19, "source":"input", "kind":"bool", "bit":3}
      ]
    }]

Le pilote transmet exclusivement des lectures. Sur le site public, SCADA_MODBUS_CONFIG est absent et le poste utilise le simulateur. [Spécifications Modbus](https://www.modbus.org/modbus-specifications)

## Alarmes de procédé

Le profil Ingénieur configure les règles dans Alarmes. Une règle associe un point nommé à une condition, un seuil ou un état BOOL, une priorité, un délai et une hystérésis. Enregistrer la règle dans le brouillon puis publier dans Versions. Le journal montre la priorité, la date d’apparition, l’état et l’identité qui a acquitté. Les modifications du Designer et des règles utilisent une révision de brouillon. Une sauvegarde concurrente affiche un conflit et préserve le travail déjà enregistré.

## Tables Excel

Le menu Tables CSV et Excel du Designer importe et exporte les tables de variables et de liaisons au format .xlsx. Le premier onglet doit reprendre les en-têtes du fichier exporté. Les champs sont traités comme des valeurs et les formules sont refusées. Les vues complètes restent disponibles en JSON.
