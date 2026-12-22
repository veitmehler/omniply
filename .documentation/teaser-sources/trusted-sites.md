# Trusted sites for teaser links

Approved by Veit on 2026-12-19 ("Yes to both, and if you can, maybe expand the list of valid sites") and expanded from the first draft of 63 to 168 sites, including the sites he named himself. On 2026-12-22 three sites that cannot be read into the article catalog (ifm.org, drruscio.com, academyofosteopathy.org) were taken off on his word. **The list the product uses is `apps/api/src/newsletter/teaser-sites.ts`; this page is its readable copy.** To add or remove a site, change it there.

How it is used: for each of an issue's three angles, the search runs inside this list. A first search covers the six core sites (Healthline, Harvard Health, the two Cleveland Clinic health sites, WebMD, Mayo Clinic) and two more broad ones; a second search covers eight of the owner's own choices; a third, with more broad and specialist sites, runs only when the first two gave too little. The results of the first two are read in turn, a site the issue has not used yet first, and the first page the check finds fit is taken. Only where the list has nothing fit does the open web search take over, behind the same check.

Addresses are exact: `health.harvard.edu` is on the list, other addresses under `harvard.edu` are not.

Tested on 45 real angles before it was built (staging, 2026-12-19, with the first draft of the list): a fit article for 43 of them, 2.5 searches and 1.6 pages read per angle on average.

## Broad sites (18): something on almost any everyday health angle

- healthline.com
- health.harvard.edu
- health.clevelandclinic.org
- my.clevelandclinic.org
- webmd.com
- mayoclinic.org
- medicalnewstoday.com
- verywellhealth.com
- verywellfit.com
- verywellmind.com
- everydayhealth.com
- hopkinsmedicine.org
- uclahealth.org
- medlineplus.gov
- nhs.uk
- sleepfoundation.org
- self.com
- prevention.com

## Integrative and natural health, chiropractic and osteopathy (33): the owner's own choice

Veit, 2026-12-19: "Dr. Mercola's website, Dr. Hyman's website, and there are a few other alternative health authority sites that are large and have credibility ... Anything in that kind of direction should be allowed." Later the same day: "all of those sites should be on the list", and a site's stance on vaccines is "not a deal breaker because it doesn't have anything to do with the angle itself". They have a search of their own for every angle, and the page check does not turn a page down for who runs the site or what else it sells; it still turns down a product page, a page that is no article, a page off the angle, and a page against the profession.

naturalheartdoctor.com was added later on 2026-12-19: it refuses a plain request and answers the fetching service the product reads pages with. drjohnbergman.com answers the same way but has no articles (his content is video), so it was dropped on Veit's word.

- articles.mercola.com
- mercola.com
- drhyman.com
- draxe.com
- drweil.com
- chriskresser.com
- drjockers.com
- drperlmutter.com
- mindbodygreen.com
- wellnessmama.com
- westonaprice.org
- osteopathic.org
- icpa4kids.com
- palmer.edu
- dynamicchiropractic.com
- drberg.com
- drwillcole.com
- drmindypelz.com
- thedr.com
- drknews.com
- drpeterosborne.com
- drrobertsilverman.com
- thedo.osteopathic.org
- amymyersmd.com
- terrywahls.com
- thyroidpharmacist.com
- zachbushmd.com
- spinalresearch.com.au
- drtenpenny.com
- naturalheartdoctor.com

## Hospitals and medical schools (patient education) (22)

- hss.edu
- pennmedicine.org
- cedars-sinai.org
- nyulangone.org
- massgeneral.org
- michiganmedicine.org
- wexnermedical.osu.edu
- health.ucdavis.edu
- utswmed.org
- rush.edu
- nm.org
- houstonmethodist.org
- henryford.com
- geisinger.org
- intermountainhealthcare.org
- uhhospitals.org
- bswhealth.com
- piedmont.org
- sharp.com
- scripps.org
- mayoclinichealthsystem.org
- hsph.harvard.edu

## Children and parents (11)

- healthychildren.org
- kidshealth.org
- chop.edu
- childrenshospital.org
- nationwidechildrens.org
- seattlechildrens.org
- choc.org
- childmind.org
- zerotothree.org
- commonsensemedia.org
- pbs.org

## Government and public health (20)

- nia.nih.gov
- niams.nih.gov
- nccih.nih.gov
- newsinhealth.nih.gov
- cdc.gov
- health.gov
- osha.gov
- womenshealth.gov
- nutrition.gov
- myplate.gov
- foodsafety.gov
- nhtsa.gov
- healthdirect.gov.au
- betterhealth.vic.gov.au
- pregnancybirthbaby.org.au
- nhsinform.scot
- hse.gov.uk
- healthlinkbc.ca
- myhealth.alberta.ca
- ccohs.ca

## Professional bodies and non-profits (33)

- handsdownbetter.org
- acatoday.org
- f4cp.org
- arthritis.org
- versusarthritis.org
- heart.org
- thensf.org
- sleepeducation.org
- orthoinfo.aaos.org
- sportsmed.org
- nata.org
- acefitness.org
- acsm.org
- eatright.org
- marchofdimes.org
- acog.org
- lamaze.org
- tommys.org
- ncoa.org
- healthinaging.org
- aarp.org
- nsc.org
- safekids.org
- mindful.org
- greatergood.berkeley.edu
- apa.org
- helpguide.org
- mhanational.org
- bonehealthandosteoporosis.org
- diabetes.org
- lung.org
- amtamassage.org
- uhms.org

## Health and lifestyle publishers (31)

- spine-health.com
- healthcentral.com
- eatingwell.com
- runnersworld.com
- bicycling.com
- outsideonline.com
- yogajournal.com
- triathlete.com
- backpacker.com
- parents.com
- whattoexpect.com
- babycenter.com
- verywellfamily.com
- todaysparent.com
- psychologytoday.com
- psychcentral.com
- theconversation.com
- npr.org
- health.usnews.com
- realsimple.com
- menshealth.com
- womenshealthmag.com
- shape.com
- wellandgood.com
- thehealthy.com
- goodhousekeeping.com
- today.com
- cnn.com
- bbc.com
- consumerreports.org
- time.com

## Left out on purpose

| Site | Why |
|---|---|
| nytimes.com, health.com, thekitchn.com, bannerhealth.com | They block our page reader: we got an "access denied" page instead of the article |
| sciencebasedmedicine.org, quackwatch.org, painscience.com | They argue against chiropractic and against much of what a wellness center offers |
| choosept.com and other physical-therapy association sites | The public site of a neighboring profession that competes with chiropractors for the same patients |
| Any other practice's, clinic's or studio's own website | A competitor, whatever the article says |
| Any store, brand or app site not named above | It is there to sell |
| pmc.ncbi.nlm.nih.gov and other research archives | Research papers, not articles for readers |

## Not yet known

Most of the added sites have not been tried by our page reader yet. A site that blocks it does no harm (the check turns the page down and the next candidate is read), but it wastes a try. After a few weeks of use the sites that never yield an article should be taken off.
