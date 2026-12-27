// Operators by the ICAO designator that starts an airline-style callsign
// (`DLH4AB` → `DLH`). Curated; designators and names checked against tar1090-db
// (https://github.com/wiedehopf/tar1090-db). An operator that is not listed
// still filters by its designator, but classifies nothing.

/** What the flights of an operator are. */
export type OperatorKind =
  /** All-cargo airline. */
  | "cargo"
  /** Passenger airline without freighters under this designator. */
  | "passenger"
  /** Passenger airline that also flies freighters under this designator. */
  | "mixed"
  /** Armed forces and government agencies. */
  | "government";

export interface Operator {
  name: string;
  kind: OperatorKind;
}

const LISTS: Record<OperatorKind, string> = {
  cargo: `
ABR ASL Airlines Ireland
ABW AirBridgeCargo
ABX ABX Air
ADB Antonov Airlines
AHK Air Hong Kong
AJT Amerijet
AMF Ameriflight
AZG Silk Way West Airlines
BCS European Air Transport
BDA Blue Dart Aviation
BGA Airbus Transport International
BOX AeroLogic
CAO Air China Cargo
CFS Empire Airlines
CHZ Challenge Airlines
CJT Cargojet
CKK China Cargo Airlines
CKS Kalitta Air
CLX Cargolux
CSG China Southern Cargo
CSS SF Airlines
CYZ China Postal Airlines
DAE DHL Aero Expreso
DHK DHL Air UK
FDX FedEx Express
GEC Lufthansa Cargo
HLF Central Airlines
ICV Cargolux Italia
LCO LATAM Cargo Chile
LTG LATAM Cargo Brasil
LYC Lynden Air Cargo
MAA Mas Air
MAL Morningstar Air
MNB MNG Airlines
MPH Martinair
MTN Mountain Air Cargo
NCA Nippon Cargo Airlines
NPT West Atlantic UK
PAC Polar Air Cargo
RMY Raya Airways
SRR Maersk Air Cargo
SWN West Atlantic Sweden
TAY ASL Airlines Belgium
UPS UPS Airlines
VDA Volga-Dnepr
WGN Western Global Airlines
WIG Wiggins Airways`,
  passenger: `
AAL American Airlines
AAY Allegiant Air
ABL Air Busan
ABQ Airblue
ABY Air Arabia
ACI Aircalin
ADO Airdo
ADY Air Arabia Abu Dhabi
AEE Aegean Airlines
AFL Aeroflot
AIQ Thai AirAsia
AMX Aeroméxico
ANE Air Nostrum
ANZ Air New Zealand
APJ Peach
ARG Aerolíneas Argentinas
ASH Mesa Airlines
ASL Air Serbia
AUA Austrian Airlines
AUI Ukraine International Airlines
AXB Air India Express
AXM AirAsia
BAW British Airways
BEL Brussels Airlines
BOV Boliviana de Aviación
BTI airBaltic
CCM Air Corsica
CDG Shandong Airlines
CFE BA CityFlyer
CFG Condor
CMP Copa Airlines
CND Corendon Dutch Airlines
CQH Spring Airlines
CRL Corsair
CSA Czech Airlines
CSH Shanghai Airlines
CSZ Shenzhen Airlines
CTN Croatia Airlines
CXA Xiamen Airlines
DAL Delta Air Lines
DLA Air Dolomiti
DLH Lufthansa
EDV Endeavor Air
EDW Edelweiss Air
EIN Aer Lingus
EJU easyJet Europe
ENT Enter Air
ENY Envoy Air
EWG Eurowings
EXS Jet2
EZS easyJet Switzerland
EZY easyJet
FBU French bee
FDB flydubai
FFT Frontier Airlines
FIN Finnair
FJL Fly Jinnah
FLE Flair Airlines
GFA Gulf Air
GJS GoJet Airlines
GLO Gol
HOP Air France Hop
HVN Vietnam Airlines
HYS HiSky Europe
IBE Iberia
IBS Iberia Express
ICE Icelandair
ISR Israir
ITY ITA Airways
JBU JetBlue
JES JetSMART
JIA PSA Airlines
JJA Jeju Air
JJP Jetstar Japan
JNA Jin Air
JST Jetstar Airways
JSX JSX
JZA Jazz Aviation
KAP Cape Air
KLC KLM Cityhopper
KLM KLM
LGL Luxair
LHX Lufthansa City Airlines
LNI Lion Air
LOG Loganair
LOT LOT Polish Airlines
LRC Avianca Costa Rica
LZB Bulgaria Air
MAC Air Arabia Maroc
MEA Middle East Airlines
MXD Batik Air
MXY Breeze Airways
NAX Norwegian Air Shuttle
NKS Spirit Airlines
NOZ Norwegian
NSZ Norwegian Air Sweden
OCN Discover Airlines
OMA Oman Air
PDT Piedmont Airlines
PGT Pegasus Airlines
POE Porter Airlines
QLK QantasLink
QXE Horizon Air
RJA Royal Jordanian
RNA Nepal Airlines
ROT TAROM
ROU Air Canada Rouge
RPA Republic Airlines
RUK Ryanair UK
RYR Ryanair
SAA South African Airways
SAS SAS
SDM Rossiya Airlines
SDR Sundair
SJO Spring Japan
SJX Starlux Airlines
SKP Skytrans
SKW SkyWest Airlines
SKY Skymark Airlines
SLM Surinam Airways
SVR Ural Airlines
SWA Southwest Airlines
SWR Swiss
SWU SkyAlps
SXS SunExpress
TAP TAP Air Portugal
TFL TUI fly Netherlands
TGW Scoot
TGZ Georgian Airways
THA Thai Airways
THT Air Tahiti Nui
TOM TUI Airways
TRA Transavia
TSC Air Transat
TTW Tigerair Taiwan
TUI TUIfly
TVF Transavia France
TVS Smartwings
TWB T'way Air
UAL United Airlines
UCA CommuteAir
VIR Virgin Atlantic
VIV Viva
VJC VietJet Air
VLG Vueling Airlines
VOI Volaris
VOS Volaris El Salvador
VOZ Virgin Australia
VTE Contour Airlines
VXP Avelo Airlines
WMT Wizz Air Malta
WUK Wizz Air UK
WZZ Wizz Air`,
  mixed: `
AAR Asiana Airlines
ACA Air Canada
AFR Air France
AHY Azerbaijan Airlines
AIC Air India
ANA All Nippon Airways
ASA Alaska Airlines
ATN Air Transport International
AVA Avianca
AZU Azul
CAL China Airlines
CCA Air China
CES China Eastern Airlines
CHH Hainan Airlines
CPA Cathay Pacific Airways
CSC Sichuan Airlines
CSN China Southern Airlines
ELY El Al
ETD Etihad Airways
ETH Ethiopian Airlines
EVA EVA Air
GIA Garuda Indonesia
GTI Atlas Air
HAL Hawaiian Airlines
IGO IndiGo
JAL Japan Airlines
KAC Kuwait Airways
KAL Korean Air
KQA Kenya Airways
LAN LATAM Chile
MAS Malaysia Airlines
MSR EgyptAir
PIA Pakistan International Airlines
QFA Qantas
QTR Qatar Airways
RAM Royal Air Maroc
SCX Sun Country Airlines
SEJ SpiceJet
SIA Singapore Airlines
SVA Saudia
TAM LATAM Brasil
THY Turkish Airlines
UAE Emirates
WJA WestJet
YZR Suparna Airlines`,
  government: `
AFB Bulgarian Air Force
AFP Portuguese Air Force
AME Spanish Air Force
ASF Austrian Air Force
ASY Royal Australian Air Force
AYB Belgian Army
BAF Belgian Air Force
BRS Brazilian Air Force
CEF Czech Air Force
CFC Royal Canadian Air Force
CIE Czech Government Flying Service
CNV US Navy Air Logistics
CTG Canadian Coast Guard
CTM French Air Force transport
DAF Danish Air Force
DAR Danish Army
DNY Danish Navy
EVY Royal Australian Air Force 34 Squadron
FAF French Air Force
FNF Finnish Air Force
FPL Australian Federal Police
GAF German Air Force
GAM German Army
GNY German Navy
GRY New York State Police
HAF Hellenic Air Force
HLA Hellenic Army
HNA Greek Navy
HRZ Croatian Air Force
HUF Hungarian Air Force
HVK Turkish Air Force
IAM Italian Air Force
ICG Icelandic Coast Guard
IFC Indian Air Force
JPR US Department of the Interior
KIW Royal New Zealand Air Force
LAF Latvian Air Force
LYF Lithuanian Air Force
MBR Brazilian Navy
NAF Royal Netherlands Air Force
NHK US Federal Aviation Administration
NOW Royal Norwegian Air Force
NRN Royal Netherlands Navy
NVY Royal Navy
PAT US Army Priority Air Transport
PCT German Navy Pollution Patrol
PLF Polish Air Force
PNY Polish Navy
PON Portuguese Navy
QID US Air Force 100th Air Refueling Wing
RCH US Air Mobility Command
RFF Russian Federation Air Force
RFR Royal Air Force
RJZ Royal Jordanian Air Force
RMF Royal Malaysian Air Force
ROF Romanian Air Force
RRR Royal Air Force
RSF Royal Saudi Air Force
SAF Republic of Singapore Air Force
SAM US Air Force 89th Airlift Wing
SQF Slovak Air Force
SSG Slovak Government Flight Service
SST Royal Canadian Mounted Police
SUI Swiss Air Force
SVF Swedish Armed Forces
TRP Maryland State Police
UAF United Arab Emirates Air Force`,
};

/** The listed operators by ICAO designator. */
export const OPERATORS: ReadonlyMap<string, Operator> = new Map(
  (Object.keys(LISTS) as OperatorKind[]).flatMap((kind) =>
    LISTS[kind]
      .trim()
      .split("\n")
      .map((row): [string, Operator] => [
        row.slice(0, 3),
        { name: row.slice(4), kind },
      ]),
  ),
);
