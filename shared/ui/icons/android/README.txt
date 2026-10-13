Android usage
Copy drawable/*.xml into app/src/main/res/drawable/.
  <ImageView android:src="@drawable/ic_search" app:tint="@color/af_primary_600" android:contentDescription="@string/search"/>
Compose: Icon(painterResource(R.drawable.ic_search), contentDescription = "Search", tint = AfColors.Primary600)
Tint comes from the view or Icon tint. strokeColor is white by design so any tint applies.
