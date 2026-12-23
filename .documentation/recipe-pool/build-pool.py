#!/usr/bin/env python3
"""
Builds the prepared recipe sets the newsletter draws from (apps/api/src/newsletter/recipe-pool.ts).

One set per season, each recipe in two versions: American measures for the northern calendars, metric first for the
southern ones. North and south meet the same dish six months apart, and a recipe is used once per calendar, so no
reader sees a dish twice (Veit, 2026-12-23: "Yes, I agree to your recipe plan").

Sources, all written by hand with no paid model call:
  winter-north.source.json   48 recipes of 2026-12-18/19, American measures          (ids winter-01 .. winter-48)
  summer-south.source.json   45 recipes of 2026-12-18/19, metric first               (ids summer-01 .. summer-45)
  winter-more.source.json    the rest of winter      } written 2026-12-23 in the token form below
  summer-more.source.json    the rest of summer      }
  spring-dishes / spring-drinks-snacks .source.json  }
  autumn-dishes / autumn-drinks-snacks .source.json  }

Token form (one text, both versions):
  {1 pound|450 g}     north "1 pound"           south "450 g (1 pound)"
  {=skillet|frying pan}  north "skillet"        south "frying pan"          (plain swap, no brackets)
  {T400}              north "400°F (200°C)"     south "200°C (400°F)"       (oven)
  {I165}              north "165°F (74°C)"      south "74°C (165°F)"        (inside the food)
  {oz15}              north "15 ounces"         south "400 g / 15 ounces"   (can and jar sizes, see CANS)
In the southern version an ingredient line also names the other word for a few foods (bell pepper (capsicum), ...),
as the summer set of 2026-12-18 does.

What is written:
  <season>-<north|south>.pool.json   the recipes as the product stores them (existing entries are kept byte for byte)
  <season>-<north|south>.md          the same, readable
  apps/api/src/newsletter/recipe-pool-data.ts
A recipe has a picture only once the picture step has made one; the twin of a recipe shares its picture. Until a
recipe has a picture the product does not hand it out (recipe-pool.ts).

Run:  python3 .documentation/recipe-pool/build-pool.py          (checks everything, writes the files)
      python3 .documentation/recipe-pool/build-pool.py --check  (checks only)
Every problem is printed; with one or more problems nothing is written.
"""
import json, os, re, sys
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))
DATA_TS = os.path.join(REPO, 'apps', 'api', 'src', 'newsletter', 'recipe-pool-data.ts')
SEASONS = ['winter', 'spring', 'summer', 'autumn']
MAX_INGREDIENTS, MAX_STEPS = 12, 8

OVEN = {'300': '150', '325': '165', '350': '175', '375': '190', '400': '200', '425': '220', '450': '230'}
INSIDE = {'145': '63', '160': '71', '165': '74'}
CANS = {
    'oz5': ('5 ounces', '150 g / 5 ounces'),
    'oz6': ('6 ounces', '170 g / 6 ounces'),
    'oz8': ('8 ounces', '225 g / 8 ounces'),
    'oz13': ('13.5 ounces', '400 ml / 13.5 ounces'),
    'oz14': ('14.5 ounces', '400 g / 14.5 ounces'),
    'oz15': ('15 ounces', '400 g / 15 ounces'),
    'oz24': ('24 ounces', '680 g / 24 ounces'),
    'oz28': ('28 ounces', '800 g / 28 ounces'),
}
# The other word a southern reader may know a food by, added once per ingredient line (never in the steps).
SOUTH_WORDS = [
    (r'\bbell peppers\b', 'bell peppers (capsicums)'), (r'\bbell pepper\b', 'bell pepper (capsicum)'),
    (r'\bcilantro\b', 'cilantro (coriander)'), (r'\bscallions\b', 'scallions (spring onions)'), (r'\bscallion\b', 'scallion (spring onion)'),
    (r'\bshrimp\b', 'shrimp (prawns)'), (r'\barugula\b', 'arugula (rocket)'), (r'\ball-purpose flour\b', 'all-purpose (plain) flour'),
    (r'\bcornstarch\b', 'cornstarch (cornflour)'),
]

problems = []


def problem(where, what):
    problems.append(f'{where}: {what}')


def render(text, hemi, where=''):
    """A token text in its northern or southern version."""
    def one(m):
        body = m.group(1)
        if body.startswith('T') and body[1:] in OVEN:
            f, c = body[1:], OVEN[body[1:]]
            return f'{f}°F ({c}°C)' if hemi == 'north' else f'{c}°C ({f}°F)'
        if body.startswith('I') and body[1:] in INSIDE:
            f, c = body[1:], INSIDE[body[1:]]
            return f'{f}°F ({c}°C)' if hemi == 'north' else f'{c}°C ({f}°F)'
        if body in CANS:
            return CANS[body][0 if hemi == 'north' else 1]
        if '|' not in body:
            problem(where, f'unknown token {{{body}}}')
            return body
        plain = body.startswith('=')
        us, metric = (body[1:] if plain else body).split('|', 1)
        if plain:
            return us if hemi == 'north' else metric
        return us if hemi == 'north' else f'{metric} ({us})'
    out = re.sub(r'\{([^{}]*)\}', one, text)
    if '{' in out or '}' in out:
        problem(where, f'unbalanced braces in: {text}')
    return out


def south_words(line):
    for pat, rep in SOUTH_WORDS:
        if re.search(pat, line) and rep.split(' (')[1].rstrip(')') not in line:
            line = re.sub(pat, rep, line, count=1)
    return line


# The winter set of 2026-12-18 is in American measures only. Its southern twin: these exact replacements, then the
# oven and inside temperatures turned round. Every changed line is printed by --show-twins for reading.
WINTER_TO_METRIC = [
    ('1 1/2 pounds ', '700 g (1 1/2 pounds) '), ('2 pounds ', '900 g (2 pounds) '), ('1 pound ', '450 g (1 pound) '),
    ('(15 ounces each)', '(400 g / 15 ounces each)'), ('(14.5 ounces)', '(400 g / 14.5 ounces)'), ('(28 ounces)', '(800 g / 28 ounces)'),
    ('(15 ounces)', '(400 g / 15 ounces)'), ('(24 ounces)', '(680 g / 24 ounces)'), ('(about 6 ounces each)', '(about 170 g / 6 ounces each)'),
    ('12 ounces ', '340 g (12 ounces) '), ('5 ounces ', '140 g (5 ounces) '), ('7 ounces ', '200 g (7 ounces) '),
    ('1 1/2-inch', '4 cm (1 1/2-inch)'), ('1/2-inch', '1 cm (1/2-inch)'), ('1-inch', '2.5 cm (1-inch)'),
    ('about 1 1/2 inches wide', 'about 4 cm (1 1/2 inches) wide'), ('by about 1 inch', 'by about 2.5 cm (1 inch)'),
    ('(10 inches)', '(25 cm / 10 inches)'), ('(2 inches)', '(5 cm / 2 inches)'),
    ('9x13-inch', '23x33 cm (9x13-inch)'), ('an 8x8-inch', 'a 20x20 cm (8x8-inch)'), ('8x8-inch', '20x20 cm (8x8-inch)'),
]


def winter_line_south(line, is_ingredient):
    out, i = '', 0
    # One pass from left to right, longest replacement first at each place, so "1 1/2-inch" is not also read as "1/2-inch".
    table = sorted(WINTER_TO_METRIC, key=lambda p: -len(p[0]))
    while i < len(line):
        for a, b in table:
            if line.startswith(a, i) and (i == 0 or not (line[i - 1].isdigit() or line[i - 1] == '/')):
                out += b
                i += len(a)
                break
        else:
            out += line[i]
            i += 1
    out = re.sub(r'(\d+)°F \((\d+)°C\)', r'\2°C (\1°F)', out)
    out = re.sub(r'(\d+)°F / (\d+)°C', r'\2°C / \1°F', out)
    if re.search(r'(?<![(/] )(?<!\()\b\d[\d /]*(?:pounds?|ounces?)\b(?! each\))(?![^(]*\))', out) and ' g ' not in out and ' g/' not in out:
        problem('winter south twin', f'an American weight is left without grams: {out}')
    return south_words(out) if is_ingredient else out


def summer_line_north(line):
    """The summer set of 2026-12-18 is metric first with American in brackets. Its northern twin keeps the American."""
    out = re.sub(r'\((about )?\d+(?:[.,]\d+)? ?(?:kg|g|ml|cm) / ([^)]+)\)', lambda m: f'({m.group(1) or ""}{m.group(2)})', line)
    out = re.sub(r'\b\d+(?:[.,]\d+)? ?(?:kg|g|ml|cm) \(((?:about )?[^)]+)\)', r'\1', out)
    out = re.sub(r'(\d+)°C \((\d+)°F\)', r'\2°F (\1°C)', out)
    out = re.sub(r'(\d+)°C / (\d+)°F', r'\2°F / \1°C', out)
    for word in [' (capsicum)', ' (capsicums)', ' (prawns)', ' (coriander)', ' (spring onions)', ' (spring onion)', ' (plain)', ' (rocket)', ' (cornflour)']:
        out = out.replace(word, '')
    if re.search(r'\b\d+ ?(?:kg|g|ml|cm)\b', out):
        problem('summer north twin', f'a metric amount is left: {out}')
    return out


def html_of(name, intro, serves, active, total, ingredients, steps):
    return {
        'title': name,
        'intro': f'<h2>{name}</h2><p>{intro}</p><p>{serves} Active time {active}, {total} in all.</p>',
        'ingredients': '<ul>' + ''.join(f'<li>{i}</li>' for i in ingredients) + '</ul>',
        'instructions': '<ol>' + ''.join(f'<li>{s}</li>' for s in steps) + '</ol>',
    }


NOT_COUNTED = re.compile(r'^(?:\d[\d /]*(?:teaspoons?|tablespoons?|cups?|pinch(?:es)?)? ?)?(?:salt|pepper|salt and pepper|black pepper|water|olive oil|oil|vegetable oil|cooking oil|cold water|hot water|ice|ice cubes)\b', re.I)
SUPPLEMENT = re.compile(r"\b(?:maca|ashwagandha|adaptogen\w*|protein powder|collagen (?:powder|peptides)|mct oil|cbd|reishi|lion's mane|creatine|spirulina powder)\b", re.I)
ALCOHOL = re.compile(r'\b(?:wine|beer|rum|vodka|whisk(?:e)?y|bourbon|brandy|liqueur|sherry|sake|mirin|kahlua|champagne|prosecco|hard cider)\b', re.I)
NOT_FOR_ALL = re.compile(r'\b(?:cheddar|raw egg|raw milk|unpasteuri[sz]ed|blue cheese|brie|camembert|prosciutto|smoked salmon|sushi|alfalfa sprouts|bean sprouts|rare\b|medium-rare)\b', re.I)
CLAIM = re.compile(r'\b(?:heal\w*|cure[sd]?|treat(?:s|ed|ing)?|prevent\w*|cleans\w*|detox\w*|inflammat\w*|anti-\w+|boost\w*|immun\w*|metabolism|superfood|medicine|medicinal|digestion|gut health|energi[sz]\w*|weight loss|burns? fat|healthy|healthier|nutritious|wholesome|guilt-free|good for you)\b', re.I)
FILLER = set('a an and the of or to in on with for from into at by as plus about each such your until then very well large small medium fresh freshly dried ground chopped diced minced sliced grated peeled halved quartered drained rinsed cooked uncooked frozen thawed ripe plain whole low sodium boneless skinless lean extra virgin finely thinly roughly cut pieces piece cubes cube strips trimmed packed optional serve serving taste more needed room temperature softened melted divided juice zest cloves clove can cans jar cup cups tablespoon tablespoons teaspoon teaspoons pound pounds ounce ounces inch pinch handful bunch head stalk stalks sprig sprigs leaves leaf slices slice wedges wedge sticks stick rounds bite size sized g kg ml cm small-diced crushed toasted unsalted salted raw baby mixed other like style light dark hot cold warm thick thin stems removed seeded cored pitted shredded torn rolled quick old fashioned natural pure real good quality any color colour red green yellow white black brown'.split())


def key_words(line):
    line = re.sub(r'\([^)]*\)', ' ', line.lower())
    words = [w for w in re.findall(r'[a-zà-ÿ]+', line) if w not in FILLER and len(w) > 2]
    return words


def stem(word):
    """apples and apple, berries and berry, tomatoes and tomato, peaches and peach read as the same word."""
    if word.endswith('ies') and len(word) > 5:
        return word[:-3] + 'y'
    for end in ('oes', 'ches', 'shes', 'sses', 'xes'):
        if word.endswith(end) and len(word) - 2 >= 3:
            return word[:-2]
    if word.endswith('s') and not word.endswith('ss') and len(word) > 3:
        return word[:-1]
    return word


def check_recipe(set_name, r, north):
    where = f'{set_name} / {r["name"]}'
    for field in ('name', 'kind', 'intro', 'serves', 'active', 'total', 'ingredients', 'steps'):
        if not r.get(field):
            problem(where, f'no {field}')
            return
    if r['kind'] not in ('dish', 'drink', 'snack'):
        problem(where, f'kind {r["kind"]}')
    counted = [i for i in north['ingredients'] if not NOT_COUNTED.match(i.strip())]
    if len(counted) > MAX_INGREDIENTS:
        problem(where, f'{len(counted)} ingredients (at most {MAX_INGREDIENTS}, not counting salt, pepper, water and oil)')
    if len(north['ingredients']) > 15:
        problem(where, f'{len(north["ingredients"])} ingredient lines (at most 15)')
    if len(north['steps']) > MAX_STEPS:
        problem(where, f'{len(north["steps"])} steps (at most {MAX_STEPS})')
    if not re.match(r'^(?:Serves|Makes) (?:about )?\d', r['serves']) or not r['serves'].endswith('.'):
        problem(where, f'servings line: {r["serves"]}')
    for t in (r['active'], r['total']):
        if not re.match(r'^\d+ (?:minutes?|hours?)(?: \d+ minutes)?(?: \([^)]*\))?$', t) and not re.match(r'^\d+ hours? and \d+ minutes$', t):
            problem(where, f'time: {t}')
    text_all = ' '.join([r['name'], r['intro']] + north['ingredients'] + north['steps'])
    for label, rx in (('supplement', SUPPLEMENT), ('alcohol', ALCOHOL), ('not for every reader', NOT_FOR_ALL)):
        m = rx.search(text_all)
        if m:
            problem(where, f'{label}: "{m.group(0)}"')
    m = CLAIM.search(r['intro'] + ' ' + r['name'])
    if m:
        problem(where, f'health promise in the name or introduction: "{m.group(0)}"')
    if re.search(r'[—–]|\.\.\.|…', text_all):
        problem(where, 'a dash or an ellipsis')
    sentences = [s for s in re.split(r'(?<=[.!?])\s+', r['intro'].strip()) if s]
    if not 2 <= len(sentences) <= 3:
        problem(where, f'the introduction has {len(sentences)} sentences (two or three)')
    # Every ingredient is used in a step: one of its own words has to appear in the steps.
    steps_text = ' '.join(north['steps']).lower()
    step_stems = {stem(w) for w in re.findall(r'[a-zà-ÿ]+', steps_text)}
    for ing in north['ingredients']:
        words = key_words(ing)
        if words and not any(stem(w) in step_stems for w in words):
            problem(where, f'ingredient not named in any step: {ing}')
    for hemi_text in north['ingredients'] + north['steps']:
        if re.search(r'\b\d+ ?(?:g|kg|ml)\b', hemi_text) and 'ounce' not in hemi_text and 'pound' not in hemi_text:
            problem(where, f'a metric amount in the American version: {hemi_text}')


def norm_name(name):
    return ' '.join(sorted(stem(w) for w in re.findall(r'[a-z]+', name.lower()) if w not in {'with', 'and', 'the', 'a', 'of', 'in', 'on'}))


def load(name):
    with open(os.path.join(HERE, name), encoding='utf-8') as f:
        return json.load(f)


def main():
    check_only = '--check' in sys.argv
    show_twins = '--show-twins' in sys.argv
    old_winter, old_summer = load('winter-north.source.json'), load('summer-south.source.json')
    old_winter_pool, old_summer_pool = load('winter-north.pool.json'), load('summer-south.pool.json')
    # The two whole seasons are written in two lists each (dishes; drinks and snacks), read in this order.
    files = {'winter': ['winter-more.source.json'], 'summer': ['summer-more.source.json'], 'spring': ['spring-dishes.source.json', 'spring-drinks-snacks.source.json'], 'autumn': ['autumn-dishes.source.json', 'autumn-drinks-snacks.source.json']}
    new = {s: [r for f in fs if os.path.exists(os.path.join(HERE, f)) for r in load(f)] for s, fs in files.items()}

    # The template must reproduce the stored recipes of 2026-12-18 exactly, or the new ones would differ in shape.
    for src, pool, label in ((old_winter, old_winter_pool, 'winter-north'), (old_summer, old_summer_pool, 'summer-south')):
        for r, p in zip(src, pool):
            h = html_of(r['name'], r['intro'], r['serves'], r['active'], r['total'], r['ingredients'], r['steps'])
            for k in ('title', 'intro', 'ingredients', 'instructions'):
                if h[k] != p[k]:
                    problem(label, f'the template does not reproduce the stored {k} of {r["name"]}')

    sets = {}  # (season, hemisphere) -> list of pool entries
    names = []  # (set, name) of every dish, once per dish

    def add(season, hemi, entry):
        sets.setdefault((season, hemi), []).append(entry)

    # Winter: the 48 of December as they are (north) and their metric twins (south).
    for r, p in zip(old_winter, old_winter_pool):
        add('winter', 'north', dict(p))
        ing = [winter_line_south(i, True) for i in r['ingredients']]
        steps = [winter_line_south(s, False) for s in r['steps']]
        if show_twins:
            for a, b in zip(r['ingredients'] + r['steps'], ing + steps):
                if a != b:
                    print(f'  winter twin | {a}\n              | {b}')
        h = html_of(r['name'], r['intro'], r['serves'], r['active'], r['total'], ing, steps)
        add('winter', 'south', {'id': p['id'] + '-metric', 'season': 'winter', 'kind': p['kind'], **h, 'imageUrl': p.get('imageUrl')})
        names.append(('winter', r['name']))
    # Summer: the 45 of December as they are (south) and their American twins (north).
    for r, p in zip(old_summer, old_summer_pool):
        add('summer', 'south', dict(p))
        ing = [summer_line_north(i) for i in r['ingredients']]
        steps = [summer_line_north(s) for s in r['steps']]
        if show_twins:
            for a, b in zip(r['ingredients'] + r['steps'], ing + steps):
                if a != b:
                    print(f'  summer twin | {a}\n              | {b}')
        h = html_of(r['name'], r['intro'], r['serves'], r['active'], r['total'], ing, steps)
        add('summer', 'north', {'id': p['id'] + '-us', 'season': 'summer', 'kind': p['kind'], **h, 'imageUrl': p.get('imageUrl')})
        names.append(('summer', r['name']))

    # Pictures made so far for the new recipes: {"spring-01": "https://..."} (written by the picture step).
    pictures = load('pictures.json') if os.path.exists(os.path.join(HERE, 'pictures.json')) else {}
    start = {'winter': len(old_winter), 'summer': len(old_summer), 'spring': 0, 'autumn': 0}
    for season in SEASONS:
        for n, r in enumerate(new[season], start=start[season] + 1):
            where = f'{season} / {r.get("name")}'
            base = f'{season}-{n:02d}'
            versions = {}
            for hemi in ('north', 'south'):
                ing = [render(i, hemi, where) for i in r.get('ingredients', [])]
                if hemi == 'south':
                    ing = [south_words(i) for i in ing]
                steps = [render(s, hemi, where) for s in r.get('steps', [])]
                versions[hemi] = {'ingredients': ing, 'steps': steps}
            for field in ('name', 'intro', 'serves', 'active', 'total'):
                if '{' in str(r.get(field, '')):
                    problem(where, f'a token in the {field}')
            check_recipe(season, r, versions['north'])
            names.append((season, r.get('name', '')))
            # The measure a season was first written in keeps the plain id; the other version carries its measure.
            first = 'south' if season == 'summer' else 'north'
            for hemi in ('north', 'south'):
                rid = base if hemi == first else base + ('-us' if hemi == 'north' else '-metric')
                h = html_of(r['name'], r['intro'], r['serves'], r['active'], r['total'], versions[hemi]['ingredients'], versions[hemi]['steps'])
                add(season, hemi, {'id': rid, 'season': season, 'kind': r['kind'], **h, 'imageUrl': pictures.get(base)})

    # No dish twice in the year: the same name, or the same words in another order.
    seen = {}
    for set_name, name in names:
        key = norm_name(name)
        if key in seen:
            problem(f'{set_name} / {name}', f'the same dish as "{seen[key][1]}" in {seen[key][0]}')
        seen[key] = (set_name, name)
    ids = Counter(e['id'] for entries in sets.values() for e in entries)
    for rid, n in ids.items():
        if n > 1:
            problem('ids', f'{rid} is used {n} times')

    print('recipes per set:')
    for season in SEASONS:
        for hemi in ('north', 'south'):
            entries = sets.get((season, hemi), [])
            kinds = Counter(e['kind'] for e in entries)
            with_picture = sum(1 for e in entries if e.get('imageUrl'))
            print(f'  {season:7s}{hemi:6s} {len(entries):3d}  dishes {kinds["dish"]:2d}  drinks {kinds["drink"]:2d}  snacks {kinds["snack"]:2d}  with a picture {with_picture}')
    print(f'dishes in all: {len(names)} (new: {sum(len(v) for v in new.values())})')

    if problems:
        print(f'\n{len(problems)} PROBLEMS, nothing written:')
        for p in problems:
            print('  - ' + p)
        sys.exit(1)
    if check_only:
        print('\nall checks passed (nothing written: --check)')
        return

    for (season, hemi), entries in sets.items():
        with open(os.path.join(HERE, f'{season}-{hemi}.pool.json'), 'w', encoding='utf-8') as f:
            json.dump(entries, f, ensure_ascii=False, indent=1)
        write_readable(season, hemi, entries)
    write_data_ts(sets)
    print('\nwritten: 8 pool files, 8 readable lists, recipe-pool-data.ts')


def lines_of(html):
    return [re.sub(r'<[^>]+>', '', x) for x in re.findall(r'<li>(.*?)</li>', html)]


def write_readable(season, hemi, entries):
    # The two lists of 2026-12-18 were written for Veit to read and stay as they are.
    if (season, hemi) in (('winter', 'north'), ('summer', 'south')):
        path = os.path.join(HERE, f'{season}-{hemi}.more.md')
        entries = [e for e in entries if int(e['id'].split('-')[1]) > (48 if season == 'winter' else 45)]
        title = f'# Recipe set: {season}, {hemi}ern calendars, the recipes added on 2026-12-23'
    else:
        path = os.path.join(HERE, f'{season}-{hemi}.md')
        title = f'# Recipe set: {season}, {hemi}ern calendars'
    measure = 'American measures' if hemi == 'north' else 'metric first, American in brackets'
    out = [title, '', f'{len(entries)} recipes, {measure}. Written by hand with no paid model call; built by `build-pool.py` from the source lists in this folder. A recipe without a picture is not handed out yet.', '']
    for n, e in enumerate(entries, start=1):
        intro = re.findall(r'<p>(.*?)</p>', e['intro'])
        out.append(f'### {n}. {e["title"]}  _({e["kind"]}, {e["id"]})_')
        out.append('')
        if e.get('imageUrl'):
            out += [f'![{e["title"]}]({e["imageUrl"]})', '']
        out += [intro[0], '', f'*{intro[1]}*', '', '**Ingredients**'] + [f'- {i}' for i in lines_of(e['ingredients'])] + ['', '**Steps**'] + [f'{k}. {s}' for k, s in enumerate(lines_of(e['instructions']), start=1)] + ['']
    with open(path, 'w', encoding='utf-8') as f:
        f.write('\n'.join(out))


def write_data_ts(sets):
    all_entries = []
    for season in ('winter', 'summer', 'spring', 'autumn'):
        for hemi in (('north', 'south') if season != 'summer' else ('south', 'north')):
            for e in sets.get((season, hemi), []):
                all_entries.append({'id': e['id'], 'hemisphere': hemi, 'season': e['season'], 'kind': e['kind'], 'title': e['title'], 'intro': e['intro'], 'ingredients': e['ingredients'], 'instructions': e['instructions'], 'imageUrl': e.get('imageUrl')})
    head = (
        '/**\n'
        ' * GENERATED by .documentation/recipe-pool/build-pool.py. Do not edit by hand: change the source list there and\n'
        ' * build again. The recipes were written by hand (2026-12-18/19 and 2026-12-23) under the recipe writer\'s rules;\n'
        ' * the readable lists are in that folder. One set per season, each recipe in American measures (north) and\n'
        ' * metric first (south). A recipe without a picture is not handed out (recipe-pool.ts).\n'
        ' */\n'
        "import type { PoolRecipe } from './recipe-pool'\n\n"
        'export const RECIPE_POOL: PoolRecipe[] = '
    )
    with open(DATA_TS, 'w', encoding='utf-8') as f:
        f.write(head + json.dumps(all_entries, ensure_ascii=False, indent=1) + '\n')


if __name__ == '__main__':
    main()
